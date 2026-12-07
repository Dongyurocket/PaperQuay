import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  checkDocsVersionHeader,
  checkNotesFtsIndex,
  checkRepoMcpBundle,
  inspectMcpConfigEntry,
} = require('../scripts/mcp-doctor.cjs');
const { initPromaWorkspaceMcpConfig } = require('../scripts/sync-mcp-config.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');

function sha256(filePath: string) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function makeBundle(root: string, version: string) {
  const bundleDir = path.join(root, 'paperquay-mcp');
  mkdirSync(path.join(bundleDir, 'node_modules', 'sqlite-vec'), { recursive: true });
  writeFileSync(path.join(bundleDir, 'server.cjs'), 'server');
  writeFileSync(path.join(bundleDir, 'ragWorker.cjs'), 'worker');
  writeFileSync(path.join(bundleDir, 'sql-wasm.wasm'), 'wasm');
  writeFileSync(path.join(bundleDir, 'node_modules', 'sqlite-vec', 'package.json'), '{}');
  writeFileSync(path.join(bundleDir, 'paperquay-mcp.cmd'), '@echo off\n');
  writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({
    schemaVersion: 2,
    name: 'paperquay-mcp',
    version,
    runtimeEntry: 'server.cjs',
    workerFile: 'ragWorker.cjs',
    serverSha256: sha256(path.join(bundleDir, 'server.cjs')),
    workerSha256: sha256(path.join(bundleDir, 'ragWorker.cjs')),
    toolCount: 35,
  }));
  return bundleDir;
}

function makeNotesDb(dataDir: string, mode: 'healthy' | 'stale' | 'dangling') {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'paperquay-notes.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE notes (id TEXT PRIMARY KEY, deleted_at TEXT, title TEXT, content_text TEXT, excerpt TEXT);
    CREATE VIRTUAL TABLE notes_fts USING fts5(note_id UNINDEXED, title, content_text, excerpt);`);
  db.prepare('INSERT INTO notes (id, deleted_at, title, content_text, excerpt) VALUES (?, NULL, ?, ?, ?)').run('live-1', 'One', 'body', '');
  db.prepare('INSERT INTO notes (id, deleted_at, title, content_text, excerpt) VALUES (?, NULL, ?, ?, ?)').run('live-2', 'Two', 'body', '');
  if (mode === 'healthy') {
    db.exec("INSERT INTO notes_fts SELECT id, title, content_text, excerpt FROM notes");
  } else if (mode === 'stale') {
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('live-1', 'One', 'body', '');
  } else {
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('live-1', 'One', 'body', '');
    db.prepare("INSERT INTO notes_fts VALUES (?, ?, ?, ?)").run('dangling', 'Dangling', 'body', '');
  }
  db.close();
  return dbPath;
}

test('mcp-doctor recognizes env-free launchers and hints on bare node', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const cmdResult = inspectMcpConfigEntry('cmd', path.join(tmpRoot, 'mcp.json'), {
      command: 'cmd.exe', args: ['/d', '/c', path.join(tmpRoot, 'paperquay-mcp.cmd')], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 35 });
    assert.equal(cmdResult.level, 'PASS');
    assert.doesNotMatch(cmdResult.detail, /missing ELECTRON_RUN_AS_NODE/);

    const shPath = path.join(tmpRoot, 'paperquay-mcp.sh');
    writeFileSync(shPath, '#!/bin/sh\n');
    const shResult = inspectMcpConfigEntry('sh', path.join(tmpRoot, 'mcp.json'), {
      command: shPath, args: [shPath], env: {},
    }, { expectedVersion: '0.5.5', expectedToolCount: 35 });
    assert.equal(shResult.level, 'PASS');

    const nodeResult = inspectMcpConfigEntry('node', path.join(tmpRoot, 'mcp.json'), {
      command: 'node', args: [path.join(tmpRoot, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' },
    }, { expectedVersion: '0.5.5', expectedToolCount: 35 });
    assert.match(nodeResult.detail, /absolute Node\.js >= 22\.13/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor distinguishes valid, tampered, and lagging schema v2 bundles', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const bundleDir = makeBundle(tmpRoot, '0.5.5');
    const entry = { command: 'node', args: [path.join(bundleDir, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' } };
    assert.equal(inspectMcpConfigEntry('valid', 'mcp.json', entry, { expectedVersion: '0.5.5', expectedToolCount: 35 }).level, 'PASS');

    writeFileSync(path.join(bundleDir, 'server.cjs'), 'tampered');
    const tampered = inspectMcpConfigEntry('tampered', 'mcp.json', entry, { expectedVersion: '0.5.5', expectedToolCount: 35 });
    assert.equal(tampered.level, 'FAIL');
    assert.match(tampered.detail, /bundle integrity corruption/);

    const lagRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
    try {
      const lagDir = makeBundle(lagRoot, '0.5.4');
      const lagging = inspectMcpConfigEntry('lagging', 'mcp.json', {
        command: 'node', args: [path.join(lagDir, 'server.cjs')], env: { ELECTRON_RUN_AS_NODE: '1' },
      }, { expectedVersion: '0.5.5', expectedToolCount: 35 });
      assert.equal(lagging.level, 'WARN');
      assert.match(lagging.detail, /installed v0\.5\.4 vs repo v0\.5\.5/);
    } finally {
      rmSync(lagRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor checks repository bundle, docs header, and read-only notes FTS health', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    mkdirSync(path.join(tmpRoot, 'packaging', 'mcp'), { recursive: true });
    assert.equal(checkRepoMcpBundle(tmpRoot)?.level, 'WARN');
    mkdirSync(path.join(tmpRoot, 'docs'), { recursive: true });
    writeFileSync(path.join(tmpRoot, 'docs', 'MCP_AGENT_INTEGRATION.md'), '> 适用版本：v0.5.5。\n');
    assert.equal(checkDocsVersionHeader(tmpRoot, '0.5.5').level, 'PASS');
    assert.equal(checkDocsVersionHeader(tmpRoot, '0.5.6').level, 'WARN');

    const healthyDir = path.join(tmpRoot, 'healthy');
    const staleDir = path.join(tmpRoot, 'stale');
    const danglingDir = path.join(tmpRoot, 'dangling');
    makeNotesDb(healthyDir, 'healthy');
    makeNotesDb(staleDir, 'stale');
    makeNotesDb(danglingDir, 'dangling');
    assert.equal(checkNotesFtsIndex(healthyDir).level, 'PASS');
    assert.match(checkNotesFtsIndex(staleDir).detail, /stale .*indexed 1 \/ live 2/);
    assert.match(checkNotesFtsIndex(danglingDir).detail, /stale .*missing 1/);
    const verifyDb = new DatabaseSync(path.join(danglingDir, 'paperquay-notes.sqlite'), { readOnly: true });
    assert.equal(Number(verifyDb.prepare('SELECT COUNT(*) AS n FROM notes_fts').get().n), 2);
    verifyDb.close();
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('sync-mcp-config initializes Proma workspace safely and supports env-free entries', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-'));
  try {
    const first = initPromaWorkspaceMcpConfig({ workspaceDir: tmpRoot, now: new Date('2026-12-07T00:00:00.000Z') });
    assert.ok(existsSync(first.configPath));
    assert.equal(first.entry.env.ELECTRON_RUN_AS_NODE, '1');
    writeFileSync(first.configPath, JSON.stringify({ servers: { sibling: { command: 'keep-me' } } }, null, 2));
    const second = initPromaWorkspaceMcpConfig({ workspaceDir: tmpRoot, envFree: true, now: new Date('2026-12-07T00:00:01.000Z') });
    const parsed = JSON.parse(readFileSync(second.configPath, 'utf8'));
    assert.equal(parsed.servers.sibling.command, 'keep-me');
    assert.deepEqual(parsed.servers.paperquay.env, {});
    assert.ok(second.backupPath && existsSync(second.backupPath));
    assert.throws(() => initPromaWorkspaceMcpConfig({ workspaceDir: '' }), /requires a workspace directory/);
    assert.throws(() => initPromaWorkspaceMcpConfig({ workspaceDir: path.join(tmpRoot, 'missing') }), /does not exist/);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});
