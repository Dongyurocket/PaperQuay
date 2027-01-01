import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { TOOLS, TOOL_ANNOTATIONS } = require('../electron/mcp/mcpTools.cjs');
const { compareSkills, copySkill } = require('../scripts/sync-skills.cjs');
const {
  inspectMcpConfigEntry,
  parseCodexPaperQuayEntry,
  readPaperQuayConfigEntry,
} = require('../scripts/mcp-doctor.cjs');
const mcpToolNames: string[] = TOOLS.map((tool: { name: string }) => tool.name);
const expectedReadOnlyCount = TOOLS.filter(
  (tool: { name: string }) => TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true,
).length;
const expectedWriteCount = TOOLS.length - expectedReadOnlyCount;

const SKILL_TOOLS: Record<string, string[]> = {
  'paperquay-cli': [],
  'paperquay-knowledge-search': [
    'get_library_overview',
    'search_papers',
    'get_paper_details',
    'get_paper_graph_neighbors',
    'get_library_graph_summary',
    'list_graph_relations',
    'list_author_aliases',
    'get_paper_brief',
    'get_papers_brief',
    'get_document_overview',
    'get_paper_outline',
    'list_categories',
    'search_knowledge_base',
    'read_paper_content',
    'list_paper_figures_and_tables',
    'read_paper_figure',
    'list_paper_references',
    'export_citations',
    'list_annotations',
    'search_notes',
    'get_note',
    'list_note_tags',
    'list_note_folders',
    'list_qa_sessions',
    'get_qa_session',
    'list_rag_index_statuses',
    'get_index_job_status',
    'list_comparison_matrices',
    'list_pdf_bookmarks',
    'list_attachment_history',
    'find_pdf_candidates',
    'inspect_runtime_diagnostics',
  ],
  'paperquay-research-workflow': [
    'get_library_overview',
    'list_categories',
    'search_papers',
    'get_paper_details',
    'get_paper_brief',
    'get_papers_brief',
    'get_document_overview',
    'estimate_document_overview',
    'generate_document_overview',
    'export_overview_to_note',
    'get_paper_outline',
    'search_knowledge_base',
    'read_paper_content',
    'list_paper_figures_and_tables',
    'read_paper_figure',
    'list_annotations',
    'list_paper_references',
    'export_citations',
    'list_qa_sessions',
    'get_qa_session',
    'get_library_graph_summary',
    'get_paper_graph_neighbors',
    'list_graph_relations',
    'manage_graph_relation',
    'list_comparison_matrices',
    'manage_comparison_matrix',
    'update_paper',
    'batch_update_papers',
    'search_notes',
    'get_note',
    'create_note',
    'update_note',
  ],
  'paperquay-zotero-sync': [
    'zotero_list_collections',
    'zotero_search_items',
    'zotero_preview_sync',
    'paperquay_sync_from_zotero',
    'zotero_list_related_notes',
  ],
  'paperquay-library-manage': [
    'get_library_overview',
    'search_papers',
    'get_paper_details',
    'list_categories',
    'import_pdfs',
    'manage_category',
    'set_paper_categories',
    'set_papers_rag_enabled',
    'set_category_rag_enabled',
    'list_rag_index_statuses',
    'preview_batch_index_papers',
    'index_papers',
    'clear_paper_rag_indexes',
    'trigger_mineru_parse',
    'calibrate_mineru_status',
    'get_index_job_status',
    'cancel_index_job',
    'update_paper',
    'batch_update_papers',
    'preview_delete_papers',
    'delete_papers',
    'preview_attachment_change',
    'inspect_pdf_identity',
    'replace_original_pdf',
    'relocate_attachment',
    'demote_original_pdf',
    'set_primary_pdf',
    'attach_version_pdf',
    'update_version_pdf',
    'remove_version_pdf',
    'attach_supplementary_pdf',
    'remove_supplementary_pdf',
    'update_translated_pdf',
    'replace_translated_pdf',
    'attach_original_pdf',
    'remove_original_pdf',
    'swap_pdf_roles',
    'attach_translated_pdf',
    'remove_translated_pdf',
    'preview_pdf_filename_normalization',
    'normalize_pdf_filenames',
    'list_author_aliases',
    'manage_author_alias',
    'audit_storage',
    'reclaim_storage',
    'find_duplicate_papers',
    'merge_duplicate_papers',
    'extract_paper_references',
    'list_missing_cited_papers',
    'list_saved_views',
    'manage_saved_views',
    'get_app_settings',
    'update_app_settings',
    'estimate_backup',
    'export_backup',
    'inspect_runtime_diagnostics',
  ],
  'paperquay-notes': [
    'search_notes',
    'get_note',
    'list_note_tags',
    'list_note_folders',
    'list_qa_sessions',
    'get_qa_session',
    'list_annotations',
    'create_note',
    'update_note',
    'delete_note',
    'create_note_folder',
    'rename_note_folder',
    'delete_note_folder',
    'get_notes_index_status',
    'rebuild_notes_index',
    'list_note_trash',
    'restore_note',
    'list_note_revisions',
    'get_note_backlinks',
    'list_pdf_bookmarks',
    'manage_pdf_bookmarks',
    'manage_annotations',
    'manage_qa_sessions',
  ],
};

function readSkillBundleText(skillDir: string): string {
  const chunks: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(md|yaml)$/i.test(entry.name)) {
        chunks.push(readFileSync(full, 'utf8'));
      }
    }
  };
  walk(skillDir);
  return chunks.join('\n');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function skillDocumentsTool(bundleText: string, tool: string): boolean {
  const escaped = escapeRegExp(tool);
  return new RegExp(`\`${escaped}(?:\\([^\`]*\\))?\``).test(bundleText)
    || new RegExp(`(?:^|[\\[,\\s])${escaped}(?=[\\],\\s]|$)`, 'm').test(bundleText);
}

test('planned skill tool matrix covers all 105 registered MCP tools (52 RO + 53 W)', () => {
  assert.equal(TOOLS.length, 105, 'MCP TOOLS registry must contain 105 tools');
  assert.equal(expectedReadOnlyCount, 52, 'MCP TOOLS registry must contain 52 read-only tools');
  assert.equal(expectedWriteCount, 53, 'MCP TOOLS registry must contain 53 write tools');
  assert.equal(new Set(mcpToolNames).size, mcpToolNames.length, 'MCP tool names must be unique');

  const plannedUnion = new Set<string>();
  for (const [skillName, tools] of Object.entries(SKILL_TOOLS)) {
    assert.equal(new Set(tools).size, tools.length, `${skillName} tool list must not contain duplicates`);
    for (const tool of tools) {
      assert.ok(mcpToolNames.includes(tool), `${skillName} matrix references unknown MCP tool: ${tool}`);
      if (skillName === 'paperquay-knowledge-search') {
        assert.equal(
          TOOL_ANNOTATIONS[tool]?.readOnlyHint,
          true,
          `paperquay-knowledge-search must only own read-only tools, found write tool: ${tool}`,
        );
      }
      plannedUnion.add(tool);
    }
  }

  assert.deepEqual(
    [...plannedUnion].sort(),
    [...new Set(mcpToolNames)].sort(),
    'SKILL_TOOLS matrix must cover every registered MCP tool (105 total)',
  );
});

test('repo skills cover the planned set and every referenced tool exists in MCP', () => {
  assert.equal(new Set(mcpToolNames).size, mcpToolNames.length, 'MCP tool names must be unique');

  const skillDirs = readdirSync(path.join(repoRoot, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert.deepEqual(skillDirs, Object.keys(SKILL_TOOLS).sort());

  const coveredTools = new Set<string>();
  for (const [skillName, tools] of Object.entries(SKILL_TOOLS)) {
    const skillDir = path.join(repoRoot, 'skills', skillName);
    const skillPath = path.join(skillDir, 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');
    const bundleText = readSkillBundleText(skillDir);
    const frontmatterName = content.match(/^name:\s*(\S+)\s*$/m)?.[1];
    assert.equal(frontmatterName, skillName, `${skillName} frontmatter name mismatch`);
    for (const tool of tools) {
      assert.ok(mcpToolNames.includes(tool), `${skillName} references unknown MCP tool: ${tool}`);
      assert.ok(skillDocumentsTool(bundleText, tool), `${skillName} must document tool ${tool}`);
      coveredTools.add(tool);
    }
  }
  assert.deepEqual(
    [...coveredTools].sort(),
    [...new Set(mcpToolNames)].sort(),
    'repo skills must cover every registered MCP tool',
  );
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

test('USER_MANUAL.zh-CN.md documents exact MCP tool count matching TOOLS.length', () => {
  const manual = readFileSync(path.join(repoRoot, 'docs/USER_MANUAL.zh-CN.md'), 'utf8');
  const countMatch = manual.match(
    /(?:共提供\s*)?(?:\*\*)?(\d+)\s*个工具（(\d+)\s*个只读[、,，]\s*(\d+)\s*个写入）(?:\*\*)?/,
  );
  assert.ok(
    countMatch,
    'docs/USER_MANUAL.zh-CN.md must state the MCP tool total and read-only/write breakdown',
  );
  assert.equal(
    Number(countMatch[1]),
    TOOLS.length,
    `docs/USER_MANUAL.zh-CN.md tool count (${countMatch[1]}) must equal TOOLS.length (${TOOLS.length})`,
  );
  assert.equal(
    Number(countMatch[2]),
    expectedReadOnlyCount,
    `docs/USER_MANUAL.zh-CN.md read-only count (${countMatch[2]}) must equal ${expectedReadOnlyCount}`,
  );
  assert.equal(
    Number(countMatch[3]),
    expectedWriteCount,
    `docs/USER_MANUAL.zh-CN.md write count (${countMatch[3]}) must equal ${expectedWriteCount}`,
  );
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

    const skillName = 'paperquay-knowledge-search';
    const meta = path.join(tmpRoot, skillName, 'paperquay-skill.json');
    rmSync(meta);
    const missing = compareSkills({ sourceDir, targetDir: tmpRoot, version: '0.5.1' });
    assert.deepEqual(missing.missingMeta, [skillName]);
    assert.deepEqual(missing.staleMeta, stale.staleMeta.filter((name: string) => name !== skillName));
    assert.deepEqual(missing.changed, []);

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
    const fakeWorker = path.join(bundleDir, 'ragWorker.cjs');
    const sqliteVecDir = path.join(bundleDir, 'node_modules', 'sqlite-vec');
    mkdirSync(sqliteVecDir, { recursive: true });
    writeFileSync(path.join(sqliteVecDir, 'package.json'), JSON.stringify({ name: 'sqlite-vec' }));
    writeFileSync(fakeExe, 'exe');
    writeFileSync(fakeServer, 'server');
    writeFileSync(fakeWorker, 'worker');
    const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');
    writeFileSync(
      path.join(bundleDir, 'bundle-manifest.json'),
      JSON.stringify({
        schemaVersion: 2,
        name: 'paperquay-mcp',
        version: '0.5.1',
        runtimeEntry: 'server.cjs',
        workerFile: 'ragWorker.cjs',
        serverSha256: sha256('server'),
        workerSha256: sha256('worker'),
        toolCount: 35,
      }),
    );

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
