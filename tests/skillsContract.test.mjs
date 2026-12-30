import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const {
  TOOLS,
  TOOL_ANNOTATIONS,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  PROMPTS,
} = require('../electron/mcp/mcpTools.cjs');
const { compareSkills, copySkill } = require('../scripts/sync-skills.cjs');
const root = path.resolve('skills');
const toolMap = new Map(TOOLS.map((tool) => [tool.name, tool]));
const promptNames = new Set(PROMPTS.map((prompt) => prompt.name));
const resources = new Set([
  ...RESOURCE_LIST.map((resource) => resource.uri),
  ...RESOURCE_TEMPLATES.map((resource) => resource.uriTemplate),
]);

const REQUIRED_TOOL_PREFIXES = [
  'attach',
  'audit',
  'batch',
  'calibrate',
  'cancel',
  'clear',
  'create',
  'delete',
  'demote',
  'estimate',
  'export',
  'extract',
  'find',
  'generate',
  'get',
  'import',
  'index',
  'inspect',
  'list',
  'manage',
  'merge',
  'normalize',
  'paperquay',
  'preview',
  'read',
  'rebuild',
  'reclaim',
  'relocate',
  'remove',
  'rename',
  'replace',
  'restore',
  'search',
  'set',
  'swap',
  'trigger',
  'update',
  'zotero',
];

const toolPrefixes = new Set([
  ...REQUIRED_TOOL_PREFIXES,
  ...TOOLS.map((tool) => tool.name.split('_')[0]),
]);

/** @type {Set<string>} */
const schemaEnumValues = new Set();
/** @type {Set<string>} */
const schemaPropertyNames = new Set();

/** @param {unknown} node */
function collectSchemaTokens(node) {
  if (!node || typeof node !== 'object') return;
  const record = /** @type {Record<string, any>} */ (node);
  if (Array.isArray(record.enum)) {
    for (const value of record.enum) {
      if (typeof value === 'string' && value.includes('_')) schemaEnumValues.add(value);
    }
  }
  if (record.properties && typeof record.properties === 'object') {
    for (const [key, prop] of Object.entries(record.properties)) {
      if (key.includes('_')) schemaPropertyNames.add(key);
      collectSchemaTokens(prop);
    }
  }
  if (record.items) collectSchemaTokens(record.items);
  if (record.additionalProperties && typeof record.additionalProperties === 'object') {
    collectSchemaTokens(record.additionalProperties);
  }
}

for (const tool of TOOLS) {
  collectSchemaTokens(tool.inputSchema);
}

/**
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function editDistance(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  const row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = a[i - 1] === b[j - 1]
        ? diagonal
        : Math.min(diagonal + 1, row[j] + 1, row[j - 1] + 1);
      diagonal = above;
    }
  }
  return row[b.length];
}

/**
 * @param {string} token
 * @returns {string | null}
 */
function findCloseRegisteredTool(token) {
  for (const name of toolMap.keys()) {
    if (Math.abs(name.length - token.length) > 2) continue;
    if (editDistance(token, name) <= 2) return name;
  }
  return null;
}

/**
 * Strip explanatory parenthetical notes while keeping `tool_name(args)` syntax intact.
 * @param {string} text
 * @returns {string}
 */
function stripParentheticalNotes(text) {
  return String(text || '')
    .replace(/（[^）]*）/g, ' ')
    .replace(/\s+\([^)]*\)/g, ' ');
}

/**
 * Extract registered MCP tool names referenced in backticks on a line/cell.
 * @param {string} text
 * @returns {string[]}
 */
function extractRegisteredToolsFromText(text) {
  /** @type {string[]} */
  const found = [];
  for (const match of String(text || '').matchAll(/`([^`]+)`/g)) {
    const token = match[1].trim();
    if (toolMap.has(token)) {
      found.push(token);
      continue;
    }
    const call = token.match(/^([a-z][a-z0-9_]*)\([^)]*\)$/);
    if (call && toolMap.has(call[1])) {
      found.push(call[1]);
    }
  }
  return found;
}

/** @param {string} dir @returns {string[]} */
function textFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? textFiles(full) : /\.(md|yaml)$/i.test(entry.name) ? [full] : [];
  });
}

test('skills reference only registered MCP tools, parameters, resources, and prompts', () => {
  for (const tool of TOOLS) {
    const prefix = tool.name.split('_')[0];
    assert.ok(toolPrefixes.has(prefix), `Missing tool prefix guard for ${tool.name}`);
  }
  const files = fs.readdirSync(root).filter((name) => name.startsWith('paperquay-'))
    .flatMap((name) => textFiles(path.join(root, name)));
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const backticks = [...content.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim());
    for (const token of backticks) {
      if (/^paperquay_[a-z0-9_]+$/.test(token) && !toolMap.has(token)) {
        assert.ok(promptNames.has(token), `${file}: unknown prompt or tool ${token}`);
        continue;
      }
      if (token.startsWith('paperquay://') && !token.startsWith('paperquay://anchor/')) {
        const normalized = token.replace(/\{[^}]+\}/g, '{paperId}');
        assert.ok(resources.has(normalized), `${file}: unknown resource ${token}`);
        continue;
      }
      if (toolMap.has(token) || promptNames.has(token)) continue;

      const call = token.match(/^([a-z][a-z0-9_]*)\(([^)]*)\)$/);
      if (call) {
        assert.ok(toolMap.has(call[1]), `${file}: unknown tool ${call[1]}`);
        const properties = toolMap.get(call[1]).inputSchema?.properties || {};
        for (const arg of call[2].split(/[,/ ]+/).filter(Boolean)) {
          assert.ok(Object.hasOwn(properties, arg), `${file}: ${call[1]} has no parameter ${arg}`);
        }
        continue;
      }

      if (schemaEnumValues.has(token) || schemaPropertyNames.has(token)) continue;

      const snake = token.match(/^([a-z][a-z0-9]*)_[a-z0-9_]+$/);
      if (snake) {
        if (toolPrefixes.has(snake[1])) {
          assert.fail(`${file}: unknown tool ${token}`);
        }
        const closeTool = findCloseRegisteredTool(token);
        if (closeTool) {
          assert.fail(`${file}: unknown tool ${token} (possible typo for ${closeTool})`);
        }
      }
    }
    for (const match of content.matchAll(/\b(docs\/[A-Za-z0-9_./-]+\.md)\b/g)) {
      assert.fail(`${file}: repository-relative path leaks into skill: ${match[1]}`);
    }
    for (const match of content.matchAll(/\b(paperquay_[a-z][a-z0-9_]*)\b/g)) {
      if (!toolMap.has(match[1])) assert.ok(promptNames.has(match[1]), `${file}: unknown prompt ${match[1]}`);
    }
    for (const match of content.matchAll(/\b(paperquay:\/\/[^\s`|)]+)\b/g)) {
      if (match[1].startsWith('paperquay://anchor/')) continue;
      const normalized = match[1].replace(/[.,;。，；）)]+$/, '').replace(/\{[^}]+\}/g, '{paperId}');
      assert.ok(resources.has(normalized), `${file}: unknown resource ${match[1]}`);
    }
  }
});

test('skill read/write tool classifications match TOOL_ANNOTATIONS.readOnlyHint', () => {
  const files = fs.readdirSync(root).filter((name) => name.startsWith('paperquay-'))
    .flatMap((name) => textFiles(path.join(root, name)))
    .filter((file) => file.endsWith('.md'));

  let checkedReadOnlyTools = 0;
  let checkedWriteTools = 0;

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    /** @type {'ro' | 'w' | null} */
    let sectionMode = null;
    /** @type {number} */
    let tableModeCol = -1;
    let inFence = false;

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const lineNo = index + 1;

      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      const headingMatch = line.match(/^#{1,6}\s+(.+?)\s*$/);
      if (headingMatch) {
        tableModeCol = -1;
        const heading = headingMatch[1].trim();
        const isRoHeading = /^(?:只读工具|只读查询工具|只读|read[\s-]?only(?:\s+tools?)?)(?:\s*[（(][^）)]*[）)])?$/i.test(heading)
          || (/[（(](?:只读|read[\s-]?only)[）)]$/i.test(heading) && !/写|write|读写/i.test(heading));
        const isWriteHeading = /^(?:写入工具|写操作工具|写入|write(?:\s+tools?)?)(?:\s*[（(][^）)]*[）)])?$/i.test(heading)
          || (/[（(](?:写入|写操作|write)[）)]$/i.test(heading) && !/只读|read[\s-]?only|读写/i.test(heading));
        if (isRoHeading && !isWriteHeading) {
          sectionMode = 'ro';
        } else if (isWriteHeading && !isRoHeading) {
          sectionMode = 'w';
        } else {
          sectionMode = null;
        }
        continue;
      }

      if (line.trim().startsWith('|') && line.trim().endsWith('|')) {
        const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim());
        const isSeparator = cells.every((cell) => /^:?-{2,}:?$/.test(cell));
        if (isSeparator) continue;
        const nextLine = lines[index + 1] || '';
        const nextIsSeparator = nextLine.trim().startsWith('|')
          && nextLine.trim().slice(1, -1).split('|').every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
        if (nextIsSeparator) {
          tableModeCol = cells.findIndex((cell) => /读写|权限|模式|access|mode/i.test(cell));
          continue;
        }
        if (tableModeCol >= 0 && tableModeCol < cells.length) {
          const modeCell = cells[tableModeCol];
          const isRoCell = /^(?:\*\*|__)?(?:RO|只读|read[\s-]?only)(?:\*\*|__)?$/i.test(modeCell);
          const isWriteCell = /^(?:\*\*|__)?(?:W(?:\s*[·•-]\s*Class\s*[ABC](?:\/[ABC])*)?|写入|写(?:\s*[·•-]\s*Class\s*[ABC](?:\/[ABC])*)?|write)(?:\*\*|__)?$/i.test(modeCell);
          if (isRoCell || isWriteCell) {
            const expectedReadOnly = isRoCell;
            const rowTools = cells
              .filter((_, colIndex) => colIndex !== tableModeCol)
              .flatMap((cell) => extractRegisteredToolsFromText(stripParentheticalNotes(cell)));
            for (const toolName of rowTools) {
              const actualReadOnly = TOOL_ANNOTATIONS[toolName]?.readOnlyHint === true;
              assert.equal(
                actualReadOnly,
                expectedReadOnly,
                `${file}:${lineNo}: table classifies "${toolName}" as ${expectedReadOnly ? 'read-only' : 'write'}, but TOOL_ANNOTATIONS.readOnlyHint is ${String(actualReadOnly)}`,
              );
              if (expectedReadOnly) checkedReadOnlyTools += 1;
              else checkedWriteTools += 1;
            }
          }
        }
        continue;
      }

      tableModeCol = -1;

      const bulletLabelMatch = line.match(/^\s*[-*]\s*(?:\*\*|__)?([^：:*_\n]+?)(?:\*\*|__)?\s*[：:]\s*(.+)$/);
      if (bulletLabelMatch) {
        const label = bulletLabelMatch[1].trim();
        const body = bulletLabelMatch[2];
        const isRoLabel = /^(?:只读|只读工具|只读查询|read[\s-]?only(?:\s+tools?)?)(?:\s*[（(][^）)]*[）)])?$/i.test(label)
          || (/[（(](?:只读|read[\s-]?only)[）)]$/i.test(label) && !/写|write|读写/i.test(label));
        const isWriteLabel = /^(?:写入|写入工具|写操作|写操作工具|write(?:\s+tools?)?)(?:\s*[（(][^）)]*[）)])?$/i.test(label)
          || (/[（(](?:写入|写操作|write)[）)]$/i.test(label) && !/只读|read[\s-]?only|读写/i.test(label));
        const isMixedLabel = /读写|只读.*写|写.*只读/i.test(label);
        /** @type {'ro' | 'w' | null} */
        const bulletMode = isRoLabel && !isWriteLabel && !isMixedLabel
          ? 'ro'
          : isWriteLabel && !isRoLabel && !isMixedLabel
            ? 'w'
            : isMixedLabel
              ? null
              : sectionMode;
        if (bulletMode) {
          const expectedReadOnly = bulletMode === 'ro';
          const toolsOnLine = extractRegisteredToolsFromText(stripParentheticalNotes(body));
          for (const toolName of toolsOnLine) {
            const actualReadOnly = TOOL_ANNOTATIONS[toolName]?.readOnlyHint === true;
            assert.equal(
              actualReadOnly,
              expectedReadOnly,
              `${file}:${lineNo}: "${label}" lists "${toolName}" as ${expectedReadOnly ? 'read-only' : 'write'}, but TOOL_ANNOTATIONS.readOnlyHint is ${String(actualReadOnly)}`,
            );
            if (expectedReadOnly) checkedReadOnlyTools += 1;
            else checkedWriteTools += 1;
          }
        }
        continue;
      }

      if (sectionMode) {
        const expectedReadOnly = sectionMode === 'ro';
        const toolsOnLine = extractRegisteredToolsFromText(stripParentheticalNotes(line));
        for (const toolName of toolsOnLine) {
          const actualReadOnly = TOOL_ANNOTATIONS[toolName]?.readOnlyHint === true;
          assert.equal(
            actualReadOnly,
            expectedReadOnly,
            `${file}:${lineNo}: section classifies "${toolName}" as ${expectedReadOnly ? 'read-only' : 'write'}, but TOOL_ANNOTATIONS.readOnlyHint is ${String(actualReadOnly)}`,
          );
          if (expectedReadOnly) checkedReadOnlyTools += 1;
          else checkedWriteTools += 1;
        }
      }
    }
  }

  assert.ok(checkedReadOnlyTools > 0, 'Expected at least one read-only tool classification to be verified across skills');
  assert.ok(checkedWriteTools > 0, 'Expected at least one write tool classification to be verified across skills');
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
    const limit = 120;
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
