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
const { buildUnifiedCatalog } = require('../electron/core/buildUnifiedCatalog.cjs');
const {
  extractGlobalOptions,
  parseOperationArgs,
  resolveOperationRoute,
} = require('../electron/cli/cliAdapter.cjs');
const { compareSkills, copySkill, detectSkillTargets, parseArgs: parseSyncArgs } = require('../scripts/sync-skills.cjs');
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

test('research workflow manifest routes resolve to registered references, tools, cliCommands, and prompts', () => {
  const dir = path.join(root, 'paperquay-research-workflow');
  const manifest = yaml.load(fs.readFileSync(path.join(dir, 'manifest.yaml'), 'utf8'));
  const catalog = buildUnifiedCatalog();
  assert.ok(manifest && manifest.routes && typeof manifest.routes === 'object');
  for (const [name, route] of Object.entries(manifest.routes)) {
    assert.ok(fs.existsSync(path.join(dir, route.reference)), `${name}: missing ${route.reference}`);
    for (const tool of route.tools) assert.ok(toolMap.has(tool), `${name}: unknown tool ${tool}`);
    assert.ok(promptNames.has(route.prompt), `${name}: unknown prompt ${route.prompt}`);
    assert.ok(
      Array.isArray(route.cliCommands) && route.cliCommands.length > 0,
      `${name}: manifest route must declare non-empty cliCommands array`,
    );
    const resolvedToolsFromCli = [];
    for (const cliCommand of route.cliCommands) {
      assert.equal(typeof cliCommand, 'string', `${name}: cliCommand must be a string`);
      const parts = cliCommand.trim().split(/\s+/);
      assert.equal(parts.length, 2, `${name}: cliCommand "${cliCommand}" must be "<group> <action>"`);
      const matched = catalog.getByCliPath(parts) || resolveOperationRoute(catalog, parts[0], parts[1])?.operation;
      assert.ok(matched, `${name}: cliCommand "${cliCommand}" not found in buildUnifiedCatalog()`);
      resolvedToolsFromCli.push(matched.mcpMeta.name);
    }
    assert.deepEqual(
      [...new Set(resolvedToolsFromCli)].sort(),
      [...new Set(route.tools)].sort(),
      `${name}: manifest cliCommands must align 1:1 with route tools`,
    );
  }
});

/**
 * Split a single shell command line into argv tokens respecting quotes.
 * @param {string} command
 * @returns {string[]}
 */
function tokenizeShellCommand(command) {
  /** @type {string[]} */
  const tokens = [];
  let current = '';
  let quote = '';
  let hasToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Split a shell line on unquoted pipes (`|`) so pipeline segments are each checked.
 * @param {string} line
 * @returns {string[]}
 */
function splitShellPipeline(line) {
  /** @type {string[]} */
  const segments = [];
  let current = '';
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < line.length) {
        current += ch + line[i + 1];
        i += 1;
      } else {
        if (ch === quote) quote = '';
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '|') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * Extract every `pq <...>` command snippet from markdown files in `skills/`.
 * @param {string} filePath
 * @returns {Array<{ lineNo: number; raw: string }>}
 */
function extractPqCommandsFromMarkdown(filePath) {
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  /** @type {Array<{ lineNo: number; raw: string }>} */
  const commands = [];
  let inFence = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      for (const segment of splitShellPipeline(trimmed)) {
        if (/^pq\s+/.test(segment)) {
          commands.push({ lineNo, raw: segment });
        }
      }
      continue;
    }
    for (const match of line.matchAll(/`([^`]+)`/g)) {
      const snippet = match[1].trim();
      if (!/^pq\s+/.test(snippet)) continue;
      for (const segment of splitShellPipeline(snippet)) {
        if (/^pq\s+/.test(segment)) {
          commands.push({ lineNo, raw: segment });
        }
      }
    }
  }
  return commands;
}

/**
 * Substitute doc placeholders (`<paperId>`, `@file`, `@paper`, etc.) with concrete parser-safe values.
 * @param {string[]} rawTokens
 * @param {{ jsonFile: string; mdFile: string }} fixtures
 * @returns {string[]}
 */
function materializeCommandTokens(rawTokens, fixtures) {
  return rawTokens.map((token) => {
    const sessionAliasMap = {
      '@paper': 'paper_session_1',
      '@note': 'note_session_1',
      '@cat': 'cat_session_1',
      '@category': 'cat_session_1',
      '@matrix': 'matrix_session_1',
    };
    const lower = token.toLowerCase();
    if (Object.hasOwn(sessionAliasMap, lower)) {
      return sessionAliasMap[/** @type {keyof typeof sessionAliasMap} */ (lower)];
    }
    if (/^@[^/\\]+\.json$/i.test(token)) return `@${fixtures.jsonFile}`;
    if (/^@[^/\\]+\.(?:md|txt)$/i.test(token)) return `@${fixtures.mdFile}`;
    if (/^--[a-z0-9-]+=@[^/\\]+\.json$/i.test(token)) {
      return `${token.slice(0, token.indexOf('=') + 1)}@${fixtures.jsonFile}`;
    }
    if (/^--[a-z0-9-]+=@[^/\\]+\.(?:md|txt)$/i.test(token)) {
      return `${token.slice(0, token.indexOf('=') + 1)}@${fixtures.mdFile}`;
    }
    return token.replace(/<([^>]+)>/g, (_, name) => {
      const key = String(name).trim();
      if (/path|file/i.test(key)) return path.join(path.dirname(fixtures.jsonFile), `${key}.pdf`);
      if (/num|count|limit|tail|page/i.test(key)) return '1';
      return `sample_${key.replace(/[^a-zA-Z0-9_-]+/g, '_')}`;
    });
  });
}

test('every pq CLI command in skills/ parses cleanly against Operation Catalog and satisfies required params', () => {
  const catalog = buildUnifiedCatalog();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-skill-cli-contract-'));
  const jsonFile = path.join(tempDir, 'payload.json');
  const mdFile = path.join(tempDir, 'card.md');
  fs.writeFileSync(jsonFile, JSON.stringify({ sample: true }), 'utf8');
  fs.writeFileSync(mdFile, '# Sample Note\n', 'utf8');

  const files = fs.readdirSync(root).filter((name) => name.startsWith('paperquay-'))
    .flatMap((name) => textFiles(path.join(root, name)))
    .filter((file) => file.endsWith('.md'));

  let checkedCommands = 0;
  try {
    for (const file of files) {
      const extracted = extractPqCommandsFromMarkdown(file);
      for (const { lineNo, raw } of extracted) {
        const loc = `${path.relative(process.cwd(), file)}:${lineNo} (${raw})`;
        const rawTokens = tokenizeShellCommand(raw);
        assert.equal(rawTokens[0], 'pq', `${loc}: expected pq command`);
        const argv = materializeCommandTokens(rawTokens.slice(1), { jsonFile, mdFile });

        const { globalOpts, rest } = extractGlobalOptions(argv);
        checkedCommands += 1;

        if (globalOpts.help || globalOpts.version || (rest.length === 1 && rest[0] === 'version')) {
          continue;
        }
        assert.ok(rest.length > 0, `${loc}: command has no subcommand (global flags only)`);

        const head = rest[0];

        if (head === 'help') {
          const helpTargets = rest.slice(1).filter((t) => !t.startsWith('-'));
          if (helpTargets.length >= 2) {
            assert.ok(resolveOperationRoute(catalog, helpTargets[0], helpTargets[1]), `${loc}: unknown help route`);
          }
          continue;
        }

        if (head === 'describe' || head === 'schema') {
          const targets = rest.slice(1).filter((t) => !t.startsWith('-'));
          assert.ok(targets.length >= 2, `${loc}: describe requires <group> <action>`);
          assert.ok(resolveOperationRoute(catalog, targets[0], targets[1]), `${loc}: unknown describe route`);
          continue;
        }

        if (head === 'list-commands') {
          for (let i = 1; i < rest.length; i += 1) {
            const t = rest[i];
            if (t === '--group' || t === '--search') {
              assert.ok(i + 1 < rest.length, `${loc}: ${t} requires value`);
              i += 1;
            } else if (
              t.startsWith('--group=')
              || t.startsWith('--search=')
              || t === '--with-schema'
              || t === '--read-only'
              || t === '--write-only'
            ) {
              continue;
            } else {
              assert.fail(`${loc}: unknown flag for list-commands: ${t}`);
            }
          }
          continue;
        }

        if (head === 'capabilities') {
          for (let i = 1; i < rest.length; i += 1) {
            const t = rest[i];
            if (t === '--profile') {
              assert.ok(rest[i + 1] === 'full' || rest[i + 1] === 'core', `${loc}: invalid --profile`);
              i += 1;
            } else if (t === '--profile=full' || t === '--profile=core') {
              continue;
            } else {
              assert.fail(`${loc}: unknown flag for capabilities: ${t}`);
            }
          }
          continue;
        }

        if (head === 'doctor' && (rest.length === 1 || rest[1] === 'env')) {
          assert.ok(rest.length <= 2, `${loc}: unexpected extra arguments for pq doctor`);
          continue;
        }

        if (head === 'setup') {
          const sub = rest[1];
          assert.ok(sub === 'path' || sub === 'shim', `${loc}: setup subcommand must be path or shim`);
          for (let i = 2; i < rest.length; i += 1) {
            const t = rest[i];
            if (t === '--dir') {
              assert.ok(i + 1 < rest.length, `${loc}: --dir requires value`);
              i += 1;
            } else if (
              t.startsWith('--dir=')
              || t === '--status'
              || t === '--add'
              || t === '--remove'
              || t === '--fix'
              || t === '--force'
            ) {
              continue;
            } else {
              assert.fail(`${loc}: unknown flag for pq setup ${sub}: ${t}`);
            }
          }
          continue;
        }

        if (head === 'session') {
          const sub = rest[1] || 'status';
          assert.ok(['status', 'use', 'clear', 'history'].includes(sub), `${loc}: unknown session action "${sub}"`);
          if (sub === 'use') {
            assert.ok(['paper', 'note', 'category', 'matrix'].includes(rest[2]), `${loc}: invalid session use kind`);
            assert.ok(Boolean(rest[3]), `${loc}: session use requires <id>`);
          }
          continue;
        }

        if (head === 'repl') {
          assert.equal(rest.length, 1, `${loc}: unexpected positional args for pq repl: ${rest.slice(1).join(' ')}`);
          continue;
        }

        if (head === 'job' && rest[1] === 'logs') {
          let jobId = '';
          for (let i = 2; i < rest.length; i += 1) {
            const t = rest[i];
            if (t === '--tail' || t === '-n') {
              assert.ok(/^\d+$/.test(String(rest[i + 1] || '')), `${loc}: --tail requires integer`);
              i += 1;
            } else if (t.startsWith('--tail=')) {
              assert.ok(/^\d+$/.test(t.slice('--tail='.length)), `${loc}: --tail requires integer`);
            } else if (t === '--job-id') {
              jobId = rest[i + 1] || '';
              i += 1;
            } else if (t.startsWith('--job-id=')) {
              jobId = t.slice('--job-id='.length);
            } else if (!t.startsWith('-') && !jobId) {
              jobId = t;
            } else {
              assert.fail(`${loc}: unknown arg for pq job logs: ${t}`);
            }
          }
          assert.ok(Boolean(jobId), `${loc}: pq job logs requires <jobId>`);
          continue;
        }

        assert.ok(rest.length >= 2 && !rest[1].startsWith('-'), `${loc}: missing <action> for group "${head}"`);
        const route = resolveOperationRoute(catalog, head, rest[1]);
        assert.ok(route, `${loc}: unknown CLI route "pq ${head} ${rest[1]}"`);

        const op = route.operation;
        let opTokens = rest.slice(2);
        if (op.operationId === 'mineru.figure' || op.mcpMeta.name === 'read_paper_figure') {
          const filtered = [];
          for (let i = 0; i < opTokens.length; i += 1) {
            const t = opTokens[i];
            if (t === '--out' || t === '-o') {
              assert.ok(i + 1 < opTokens.length, `${loc}: ${t} requires file path`);
              i += 1;
            } else if (t.startsWith('--out=') || t === '--include-base64' || t.startsWith('--include-base64=')) {
              continue;
            } else {
              filtered.push(t);
            }
          }
          opTokens = filtered;
        }

        /** @type {Record<string, unknown>} */
        const presetInput = { ...route.presetInput };
        const props = op.inputSchema?.properties && typeof op.inputSchema.properties === 'object'
          ? op.inputSchema.properties
          : {};
        if (globalOpts.fromPreview) {
          const previewFields = {
            paperId: 'sample_paperId',
            paperIds: ['sample_paperId'],
            sourcePath: path.join(tempDir, 'sample.pdf'),
            attachmentId: 'att_sample',
            previewVersion: '1735000000000.digest',
            planHash: 'hash_sample',
            expectedUpdatedAt: 1735000000000,
            requestId: 'cli-preview-req',
          };
          for (const [k, v] of Object.entries(previewFields)) {
            if (Object.hasOwn(props, k) && presetInput[k] === undefined) {
              presetInput[k] = v;
            }
          }
        }

        const payload = parseOperationArgs(op, opTokens, {
          inputJson: globalOpts.inputJson,
          presetInput,
          stdinText: globalOpts.stdinIds ? 'sample_paper_1\nsample_paper_2\n' : null,
          stdinIds: globalOpts.stdinIds,
        });

        if (!globalOpts.inputJson) {
          const requiredFields = Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : [];
          for (const reqField of requiredFields) {
            assert.notEqual(
              payload[reqField],
              undefined,
              `${loc}: missing required parameter "${reqField}" for "pq ${op.cliMeta.path.join(' ')}"`,
            );
          }
        }
      }
    }
    assert.ok(checkedCommands >= 50, `Expected at least 50 pq CLI commands verified across skills/, got ${checkedCommands}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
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

test('sync-skills --init seeds empty standard targets and creates missing --target directory', () => {
  assert.equal(parseSyncArgs(['--init']).init, true);
  assert.equal(parseSyncArgs([]).init, false);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-skill-init-'));
  const prevEnv = process.env.PAPERQUAY_SKILLS_DIR;
  try {
    delete process.env.PAPERQUAY_SKILLS_DIR;
    const fakeHome = path.join(temp, 'home');
    const fakeRepo = path.join(temp, 'workspace', 'repo');
    const emptyCodex = path.join(fakeHome, '.codex', 'skills');
    fs.mkdirSync(fakeRepo, { recursive: true });
    fs.mkdirSync(emptyCodex, { recursive: true });

    const defaultDetected = detectSkillTargets({ homeDir: fakeHome, repoRoot: fakeRepo, includeEmpty: false });
    assert.equal(defaultDetected.includes(emptyCodex), false);

    const initDetected = detectSkillTargets({ homeDir: fakeHome, repoRoot: fakeRepo, includeEmpty: true });
    assert.equal(initDetected.includes(emptyCodex), true);

    const freshTarget = path.join(temp, 'brand-new-skills-dir');
    assert.equal(fs.existsSync(freshTarget), false);
    const res = spawnSync(process.execPath, ['scripts/sync-skills.cjs', '--init', '--target', freshTarget], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Synced 6 PaperQuay skills/);
    assert.equal(fs.existsSync(path.join(freshTarget, 'paperquay-cli', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(freshTarget, 'paperquay-knowledge-search', 'SKILL.md')), true);
  } finally {
    if (prevEnv === undefined) delete process.env.PAPERQUAY_SKILLS_DIR;
    else process.env.PAPERQUAY_SKILLS_DIR = prevEnv;
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
