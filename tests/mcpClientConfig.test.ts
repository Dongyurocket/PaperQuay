import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildMcpClientConfig, nodeSatisfiesSqlite, probeSystemNodePath } = require('../electron/backend/mcpClientConfig.cjs');

test('nodeSatisfiesSqlite requires the Node.js release that stabilises node:sqlite', () => {
  // node:sqlite 在 22.5 引入实验实现，22.13 才可用于本项目（D8-5 / F3）。
  assert.equal(nodeSatisfiesSqlite('22.4.9'), false);
  assert.equal(nodeSatisfiesSqlite('22.5.0'), false);
  assert.equal(nodeSatisfiesSqlite('22.12.0'), false);
  assert.equal(nodeSatisfiesSqlite('22.13.0'), true);
  assert.equal(nodeSatisfiesSqlite('v24.15.0'), true);
});

test('installed MCP config launches the bundle with Electron as Node', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-config-'));
  try {
    const resourcesPath = path.join(root, 'resources');
    const entry = path.join(resourcesPath, 'paperquay-mcp', 'server.cjs');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, '// bundle');
    const execPath = path.join(root, 'PaperQuay.exe');

    const config = buildMcpClientConfig({
      isPackaged: true,
      execPath,
      resourcesPath,
      appPath: path.join(resourcesPath, 'app.asar'),
      dataDir: path.join(root, 'PaperQuay'),
      nodeVersion: '24.15.0',
      systemNodeVersion: null,
    });

    assert.equal(config.mode, 'installed');
    assert.equal(config.command, execPath);
    assert.deepEqual(config.env, { ELECTRON_RUN_AS_NODE: '1' });
    assert.equal(config.args[0], entry);
    assert.equal(config.args.at(-2), '--data-dir');
    assert.equal(config.entryExists, true);
    assert.match(config.snippets.proma, /ELECTRON_RUN_AS_NODE/);
    assert.match(config.snippets.codex, /ELECTRON_RUN_AS_NODE/);
    assert.match(config.snippets.claude, /PaperQuay.exe|server\.cjs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('development MCP config points at the source entry and system Node', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-dev-config-'));
  try {
    const entry = path.join(root, 'bin', 'paperquay-mcp.cjs');
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, '// source');

    const config = buildMcpClientConfig({
      isPackaged: false,
      execPath: path.join(root, 'electron.exe'),
      resourcesPath: path.join(root, 'resources'),
      appPath: root,
      dataDir: '',
      nodeVersion: '24.15.0',
      systemNodeVersion: '22.4.0',
    });

    assert.equal(config.mode, 'development');
    assert.equal(config.command, 'node');
    assert.deepEqual(config.env, {});
    assert.equal(config.args[0], entry);
    assert.equal(config.systemNodeSatisfiesSqlite, false);
    assert.doesNotMatch(config.snippets.proma, /ELECTRON_RUN_AS_NODE/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing packaged entry remains an installed configuration', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-missing-config-'));
  try {
    const resourcesPath = path.join(root, 'resources');
    const execPath = path.join(root, 'PaperQuay.exe');
    const config = buildMcpClientConfig({
      isPackaged: true,
      execPath,
      resourcesPath,
      appPath: path.join(resourcesPath, 'app.asar'),
      systemNodeVersion: null,
    });

    assert.equal(config.mode, 'installed');
    assert.equal(config.entry, path.join(resourcesPath, 'paperquay-mcp', 'server.cjs'));
    assert.equal(config.entryExists, false);
    assert.equal(config.command, execPath);
    assert.deepEqual(config.env, { ELECTRON_RUN_AS_NODE: '1' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('env-free packaged launchers use platform wrappers and omit env', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-launcher-config-'));
  try {
    const resourcesPath = path.join(root, 'resources');
    const bundleDir = path.join(resourcesPath, 'paperquay-mcp');
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(path.join(bundleDir, 'paperquay-mcp.cmd'), '@echo off\r\n');
    writeFileSync(path.join(bundleDir, 'paperquay-mcp.sh'), '#!/bin/sh\n');
    const common = { isPackaged: true, resourcesPath, execPath: path.join(root, 'PaperQuay.exe'), dataDir: path.join(root, 'data'), env: {}, systemNodeVersion: null };

    const windows = buildMcpClientConfig({ ...common, platform: 'win32' });
    assert.equal(windows.envFreeLauncher.mode, 'cmd-wrapper');
    assert.equal(windows.envFreeLauncher.command, 'cmd.exe');
    assert.deepEqual(windows.envFreeLauncher.args, ['/d', '/c', path.join(bundleDir, 'paperquay-mcp.cmd'), '--data-dir', common.dataDir]);
    assert.equal(windows.envFreeLauncher.exists, true);
    assert.equal(JSON.parse(windows.envFreeSnippets.claude).mcpServers.paperquay.env, undefined);

    for (const platform of ['darwin', 'linux']) {
      const config = buildMcpClientConfig({ ...common, platform });
      assert.equal(config.envFreeLauncher.mode, 'sh-wrapper');
      assert.equal(config.envFreeLauncher.command, path.join(bundleDir, 'paperquay-mcp.sh'));
      assert.equal(config.envFreeLauncher.exists, true);
      assert.equal(JSON.parse(config.envFreeSnippets.proma).servers.paperquay.env, undefined);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('probeSystemNodePath enforces the 22.13 minimum and development falls back to node', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'paperquay-system-node-'));
  try {
    const binary = path.join(root, 'node');
    writeFileSync(binary, 'stub');
    const fakeFs = { existsSync: (candidate) => candidate === binary };
    const probe = (version) => probeSystemNodePath({
      fs: fakeFs,
      platform: 'linux',
      process: { platform: 'linux', versions: { electron: 'x' }, execPath: '/electron' },
      execFileSync: (command, args) => args[0] === 'node' ? binary : version,
    });
    assert.deepEqual(probe('v22.13.0'), { path: binary, version: 'v22.13.0' });
    assert.equal(probe('v22.12.9'), null);

    const config = buildMcpClientConfig({
      isPackaged: false,
      appPath: root,
      env: {},
      systemNodeVersion: null,
      systemNodePath: null,
    });
    assert.equal(config.command, 'node');
    assert.equal(config.nodeResolution, 'path-node-fallback');
    assert.equal(config.devNodeHint, 'System Node.js 22.13 or newer was not detected.');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
