import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { TOOLS } = require('../electron/mcp/mcpTools.cjs');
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
