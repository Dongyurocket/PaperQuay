import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { TOOLS, RESOURCE_LIST, RESOURCE_TEMPLATES, PROMPTS } = require('../electron/mcp/mcpTools.cjs');
const { compareSkills, copySkill } = require('../scripts/sync-skills.cjs');
const root = path.resolve('skills');
const toolMap = new Map(TOOLS.map((tool) => [tool.name, tool]));
const promptNames = new Set(PROMPTS.map((prompt) => prompt.name));
const resources = new Set([
  ...RESOURCE_LIST.map((resource) => resource.uri),
  ...RESOURCE_TEMPLATES.map((resource) => resource.uriTemplate),
]);

function textFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? textFiles(full) : /\.(md|yaml)$/i.test(entry.name) ? [full] : [];
  });
}

test('skills reference only registered MCP tools, parameters, resources, and prompts', () => {
  const files = fs.readdirSync(root).filter((name) => name.startsWith('paperquay-'))
    .flatMap((name) => textFiles(path.join(root, name)));
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const backticks = [...content.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    for (const token of backticks) {
      if (/^paperquay_[a-z0-9_]+$/.test(token) && !toolMap.has(token)) assert.ok(promptNames.has(token), `${file}: unknown prompt ${token}`);
      if (token.startsWith('paperquay://') && !token.startsWith('paperquay://anchor/')) {
        const normalized = token.replace(/\{[^}]+\}/g, '{paperId}');
        assert.ok(resources.has(normalized), `${file}: unknown resource ${token}`);
      }
      if (toolMap.has(token)) continue;
      if (/^(?:search|read|get|list|export|create|update|delete|manage|set|import|attach|remove|preview|zotero)_[a-z0-9_]+$/.test(token)) {
        assert.fail(`${file}: unknown tool ${token}`);
      }
      const call = token.match(/^([a-z][a-z0-9_]*)\(([^)]*)\)$/);
      if (call) {
        assert.ok(toolMap.has(call[1]), `${file}: unknown tool ${call[1]}`);
        const properties = toolMap.get(call[1]).inputSchema?.properties || {};
        for (const arg of call[2].split(/[,/ ]+/).filter(Boolean)) {
          assert.ok(Object.hasOwn(properties, arg), `${file}: ${call[1]} has no parameter ${arg}`);
        }
      }
    }
    for (const match of content.matchAll(/\b(docs\/[A-Za-z0-9_./-]+\.md)\b/g)) {
      assert.fail(`${file}: repository-relative path leaks into skill: ${match[1]}`);
    }
    for (const match of content.matchAll(/\b(paperquay_[a-z][a-z0-9_]*)\b/g)) {
      if (!toolMap.has(match[1])) assert.ok(promptNames.has(match[1]), `${file}: unknown prompt ${match[1]}`);
    }
    for (const match of content.matchAll(/\b(paperquay:\/\/[^\s`|]+)\b/g)) {
      if (match[1].startsWith('paperquay://anchor/')) continue;
      const normalized = match[1].replace(/[.,;]$/, '').replace(/\{[^}]+\}/g, '{paperId}');
      assert.ok(resources.has(normalized), `${file}: unknown resource ${match[1]}`);
    }
  }
});

test('research workflow manifest routes resolve to registered references, tools, and prompts', () => {
  const dir = path.join(root, 'paperquay-research-workflow');
  const manifest = yaml.load(fs.readFileSync(path.join(dir, 'manifest.yaml'), 'utf8'));
  assert.ok(manifest && manifest.routes && typeof manifest.routes === 'object');
  for (const [name, route] of Object.entries(manifest.routes)) {
    assert.ok(fs.existsSync(path.join(dir, route.reference)), `${name}: missing ${route.reference}`);
    for (const tool of route.tools) assert.ok(toolMap.has(tool), `${name}: unknown tool ${tool}`);
    assert.ok(promptNames.has(route.prompt), `${name}: unknown prompt ${route.prompt}`);
  }
});

test('skill entrypoints stay within line limits', () => {
  for (const name of fs.readdirSync(root).filter((item) => item.startsWith('paperquay-'))) {
    const skill = fs.readFileSync(path.join(root, name, 'SKILL.md'), 'utf8');
    const limit = name === 'paperquay-research-workflow' ? 95 : 120;
    assert.ok(skill.trimEnd().split(/\r?\n/).length <= limit, `${name}/SKILL.md exceeds ${limit} lines`);
  }
});

test('sync recursively copies references and detects a one-character reference change', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-skill-contract-'));
  try {
    const source = path.join(temp, 'source');
    const target = path.join(temp, 'target');
    const skill = path.join(source, 'paperquay-fixture');
    fs.mkdirSync(path.join(skill, 'references'), { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '# fixture\n');
    fs.writeFileSync(path.join(skill, 'manifest.yaml'), 'routes: {}\n');
    const ref = path.join(skill, 'references', 'nested.md');
    fs.mkdirSync(path.dirname(ref), { recursive: true });
    fs.writeFileSync(ref, 'alpha\n');
    fs.mkdirSync(target);
    copySkill('paperquay-fixture', { sourceDir: source, targetDir: target, dryRun: false, version: 'test' });
    assert.equal(fs.readFileSync(path.join(target, 'paperquay-fixture', 'manifest.yaml'), 'utf8'), 'routes: {}\n');
    assert.equal(fs.readFileSync(path.join(target, 'paperquay-fixture', 'references', 'nested.md'), 'utf8'), 'alpha\n');
    assert.deepEqual(compareSkills({ sourceDir: source, targetDir: target, version: 'test' }).changed, []);
    fs.writeFileSync(path.join(target, 'paperquay-fixture', 'references', 'nested.md'), 'alphb\n');
    assert.deepEqual(compareSkills({ sourceDir: source, targetDir: target, version: 'test' }).changed, ['paperquay-fixture']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('skills check leaves missing and outdated metadata alone and rejects installed content drift', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-skill-check-'));
  try {
    for (const name of fs.readdirSync(root).filter((entry) => entry.startsWith('paperquay-'))) {
      copySkill(name, { sourceDir: root, targetDir: target, dryRun: false, version: '0.0.1' });
    }
    const dir = path.join(target, 'paperquay-knowledge-search');
    const meta = path.join(dir, 'paperquay-skill.json');
    fs.rmSync(meta);
    const check = () => spawnSync(process.execPath, ['scripts/sync-skills.cjs', '--check', '--target', target], {
      encoding: 'utf8',
    });
    const result = check();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Missing metadata/);
    assert.match(result.stdout, /Version only/);
    assert.equal(fs.existsSync(meta), false);
    fs.appendFileSync(path.join(dir, 'SKILL.md'), 'x');
    const drift = check();
    assert.equal(drift.status, 1);
    assert.match(drift.stderr, /stale content: paperquay-knowledge-search/);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('direct sync-skills CLI with --target syncs by default unless --check is passed', () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-skill-cli-sync-'));
  try {
    const sync = spawnSync(process.execPath, ['scripts/sync-skills.cjs', '--target', target], {
      encoding: 'utf8',
    });
    assert.equal(sync.status, 0, sync.stderr);
    assert.match(sync.stdout, /Synced \d+ PaperQuay skills/);
    const metaPath = path.join(target, 'paperquay-knowledge-search', 'paperquay-skill.json');
    assert.equal(fs.existsSync(metaPath), true);
    const check = spawnSync(process.execPath, ['scripts/sync-skills.cjs', '--check', '--target', target], {
      encoding: 'utf8',
    });
    assert.equal(check.status, 0, check.stderr);
  } finally {
    fs.rmSync(target, { recursive: true, force: true });
  }
});
