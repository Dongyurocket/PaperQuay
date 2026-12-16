import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
const { compareSkills, copySkill } = require('../scripts/sync-skills.cjs');
const {
  inspectMcpConfigEntry,
  parseCodexPaperQuayEntry,
  readPaperQuayConfigEntry,
} = require('../scripts/mcp-doctor.cjs');
const mcpToolNames = TOOLS.map((tool: { name: string }) => tool.name);

const SKILL_TOOLS: Record<string, string[]> = {
  'paperquay-knowledge-search': [
    'get_library_overview',
    'search_papers',
    'get_paper_details',
    'get_paper_graph_neighbors',
    'get_paper_brief',
    'get_paper_outline',
    'list_categories',
    'search_knowledge_base',
    'read_paper_content',
    'read_paper_figure',
    'list_paper_references',
    'export_citations',
    'list_annotations',
    'search_notes',
    'get_note',
    'list_note_tags',
    'list_note_folders',
  ],
  'paperquay-research-workflow': [
    'get_library_overview',
    'list_categories',
    'search_papers',
    'get_paper_brief',
    'get_paper_outline',
    'search_knowledge_base',
    'read_paper_content',
    'read_paper_figure',
    'list_annotations',
    'list_paper_references',
    'get_paper_graph_neighbors',
    'export_citations',
    'search_notes',
    'create_note',
    'update_note',
  ],
  'paperquay-zotero-sync': [
    'zotero_list_collections',
    'zotero_search_items',
    'zotero_preview_sync',
    'paperquay_sync_from_zotero',
  ],
  'paperquay-library-manage': [
    'search_papers',
    'get_paper_details',
    'list_categories',
    'import_pdfs',
    'manage_category',
    'set_paper_categories',
    'update_paper',
    'delete_papers',
    'attach_translated_pdf',
    'remove_translated_pdf',
    'preview_pdf_filename_normalization',
    'normalize_pdf_filenames',
  ],
  'paperquay-notes': [
    'search_notes',
    'get_note',
    'list_note_tags',
    'list_note_folders',
    'create_note',
    'update_note',
    'delete_note',
    'create_note_folder',
    'rename_note_folder',
    'delete_note_folder',
  ],
};

test('repo skills cover the planned set and every referenced tool exists in MCP', () => {
  assert.equal(new Set(mcpToolNames).size, mcpToolNames.length, 'MCP tool names must be unique');

  const skillDirs = readdirSync(path.join(repoRoot, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(skillDirs, Object.keys(SKILL_TOOLS).sort());

  for (const [skillName, tools] of Object.entries(SKILL_TOOLS)) {
    const skillPath = path.join(repoRoot, 'skills', skillName, 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');
    const frontmatterName = content.match(/^name:\s*(\S+)\s*$/m)?.[1];
    assert.equal(frontmatterName, skillName, `${skillName} frontmatter name mismatch`);
    for (const tool of tools) {
      assert.ok(mcpToolNames.includes(tool), `${skillName} references unknown MCP tool: ${tool}`);
      assert.ok(content.includes(`\`${tool}\``), `${skillName} must document tool ${tool}`);
    }
  }
});

test('MCP integration guide documents every registered tool and repo skill', () => {
  const guide = readFileSync(path.join(repoRoot, 'docs/MCP_AGENT_INTEGRATION.md'), 'utf8');
  for (const tool of new Set(mcpToolNames)) {
    assert.ok(guide.includes(`\`${tool}\``), `MCP guide must document tool ${tool}`);
  }
  for (const skillName of Object.keys(SKILL_TOOLS)) {
    assert.ok(guide.includes(`skills/${skillName}/SKILL.md`), `MCP guide must reference ${skillName}`);
  }
});

test('sync-skills detects stale target metadata version and missing metadata', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-skills-sync-'));
  try {
    const sourceDir = path.join(repoRoot, 'skills');
    for (const skillName of Object.keys(SKILL_TOOLS)) {
      copySkill(skillName, { sourceDir, targetDir: tmpRoot, dryRun: false, version: '0.4.46' });
    }

    const stale = compareSkills({ sourceDir, targetDir: tmpRoot, version: '0.5.1' });
    assert.equal(stale.missing.length, 0);
    assert.equal(stale.changed.length, 0);
    assert.deepEqual(stale.staleMeta, Object.keys(SKILL_TOOLS).sort());

    for (const skillName of Object.keys(SKILL_TOOLS)) {
      copySkill(skillName, { sourceDir, targetDir: tmpRoot, dryRun: false, version: '0.5.1' });
    }
    const fresh = compareSkills({ sourceDir, targetDir: tmpRoot, version: '0.5.1' });
    assert.equal(fresh.missing.length, 0);
    assert.equal(fresh.changed.length, 0);
    assert.equal(fresh.staleMeta.length, 0);
    assert.equal(fresh.orphaned.length, 0);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('mcp-doctor parses Proma, mcpServers JSON, and Codex TOML entries and flags missing env', () => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-doctor-'));
  try {
    const appDir = path.join(tmpRoot, 'app');
    const bundleDir = path.join(appDir, 'resources', 'paperquay-mcp');
    mkdirSync(bundleDir, { recursive: true });
    const fakeExe = path.join(appDir, 'PaperQuay.exe');
    const fakeServer = path.join(bundleDir, 'server.cjs');
    writeFileSync(fakeExe, 'exe');
    writeFileSync(fakeServer, 'server');
    writeFileSync(path.join(bundleDir, 'bundle-manifest.json'), JSON.stringify({ version: '0.5.1', toolCount: 35 }));

    const mcpServersPath = path.join(tmpRoot, 'mcp_config.json');
    writeFileSync(mcpServersPath, JSON.stringify({
      mcpServers: {
        paperquay: {
          command: fakeExe,
          args: [fakeServer, '--data-dir', tmpRoot],
          env: { ELECTRON_RUN_AS_NODE: '1' },
        },
      },
    }));
    const parsedStd = readPaperQuayConfigEntry(mcpServersPath);
    assert.equal(parsedStd?.format, 'mcpServers-json');
    const okResult = inspectMcpConfigEntry('Antigravity', mcpServersPath, parsedStd, {
      expectedVersion: '0.5.1',
      expectedToolCount: 35,
    });
    assert.equal(okResult.level, 'PASS');
    assert.match(okResult.detail, /v0\.5\.1\/35 tools/);

    const codexToml = [
      '[mcp_servers.paperquay]',
      `command = "${fakeExe.replace(/\\/g, '/')}"`,
      `args = ["${fakeServer.replace(/\\/g, '/')}", "--data-dir", "${tmpRoot.replace(/\\/g, '/')}"]`,
      '',
      '[mcp_servers.paperquay.env]',
      'ELECTRON_RUN_AS_NODE = "1"',
    ].join('\n');
    const parsedCodex = parseCodexPaperQuayEntry(codexToml);
    assert.equal(parsedCodex?.format, 'codex-toml');
    assert.equal(parsedCodex?.env.ELECTRON_RUN_AS_NODE, '1');
    const codexOk = inspectMcpConfigEntry('Codex', 'config.toml', parsedCodex, {
      expectedVersion: '0.5.1',
      expectedToolCount: 35,
    });
    assert.equal(codexOk.level, 'PASS');

    const missingEnv = inspectMcpConfigEntry('Broken', mcpServersPath, {
      ...parsedStd,
      env: {},
    }, {
      expectedVersion: '0.5.1',
      expectedToolCount: 35,
    });
    assert.equal(missingEnv.level, 'WARN');
    assert.match(missingEnv.detail, /ELECTRON_RUN_AS_NODE=1/);

    const windowsLauncherPath = path.join(tmpRoot, 'paperquay-mcp.cmd');
    writeFileSync(windowsLauncherPath, '@echo off\r\n');
    const windowsLauncher = inspectMcpConfigEntry('Windows launcher', mcpServersPath, {
      command: 'cmd.exe',
      args: ['/d', '/c', windowsLauncherPath],
      env: {},
    }, { expectedVersion: '0.5.1', expectedToolCount: 35 });
    assert.equal(windowsLauncher.level, 'PASS');
    assert.doesNotMatch(windowsLauncher.detail, /missing ELECTRON_RUN_AS_NODE/);

    const unixLauncherPath = path.join(tmpRoot, 'paperquay-mcp.sh');
    writeFileSync(unixLauncherPath, '#!/bin/sh\n');
    const unixLauncher = inspectMcpConfigEntry('Unix launcher', unixLauncherPath, {
      command: unixLauncherPath,
      args: [unixLauncherPath],
      env: {},
    }, { expectedVersion: '0.5.1', expectedToolCount: 35 });
    assert.equal(unixLauncher.level, 'PASS');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('McpSettingsSection aligns Node.js requirement wording to 22.13', () => {
  const source = readFileSync(path.join(repoRoot, 'src/app/settings/McpSettingsSection.tsx'), 'utf8');
  assert.doesNotMatch(source, /22\.5/);
  assert.match(source, /22\.13/);
});
