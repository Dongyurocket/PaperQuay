'use strict';

/**
 * Transport-neutral Unified Operation Catalog builder.
 *
 * Dynamically combines:
 * 1. Domain `*_OPERATION_DEFINITIONS` (currently `ragIndexWrite.cjs` and any
 *    future Wave 2/Merge 2 domain operation definitions passed via options or
 *    exported by `mcpTools.cjs`), and
 * 2. Every tool registered in `electron/mcp/mcpTools.cjs` (`TOOLS`,
 *    `TOOL_ANNOTATIONS`, `TOOL_DESCRIPTORS`, `createToolHandlers`).
 *
 * Key architectural guarantees (D7 / Codex review):
 * - Automatically picks up ALL registered tools (current 70 and future 105+
 *   after Merge 2) with deterministic `operationId` and unique `cliMeta.path`.
 * - Filters out pure MCP protocol parameters (e.g. `allowWhileAppRunning`) from
 *   CLI flags & CLI schema projections; the CLI transport layer injects
 *   parallel-write authorization via `--allow-parallel` instead.
 * - Preserves unified business schema validation and forwards `ctx.signal`,
 *   `ctx.onProgress`, `ctx.transport`, and `ctx.passwordProvider`.
 */

const {
  createOperationCatalog,
  createOperationError,
  defineOperation,
} = require('./operationCatalog.cjs');
const defaultMcpTools = require('../mcp/mcpTools.cjs');
const ragIndexWriteDomain = require('../mcp/domains/ragIndexWrite.cjs');

/**
 * Pure MCP protocol parameters that MUST NOT be exposed as CLI flags.
 * CLI injects parallel write authorization via global `--allow-parallel`.
 */
const MCP_ONLY_PARAM_NAMES = Object.freeze(['allowWhileAppRunning']);

/**
 * Array parameters carrying filesystem paths that must never be comma-split
 * (academic PDF filenames frequently contain commas such as "Smith, 2024.pdf").
 */
const PATH_ARRAY_PARAM_NAMES = Object.freeze(['paths', 'filePaths', 'sourcePaths']);

/** @type {ReadonlySet<string>} */
const MCP_ONLY_PARAM_SET = new Set(MCP_ONLY_PARAM_NAMES);

/**
 * @typedef {{
 *   operationId: string;
 *   path: readonly string[];
 *   writeClass?: 'read' | 'A' | 'B' | 'C';
 *   profiles?: readonly ('full' | 'core')[];
 *   supportsJsonl?: boolean;
 *   positionals?: readonly { name: string; description?: string; required?: boolean; variadic?: boolean }[];
 * }} StaticToolMapping
 */

/**
 * Canonical mapping table covering all 70 baseline + Batch C tools and all
 * 35 planned Wave 2 tools (total 105). Unknown future tools fall back cleanly
 * to a deterministic, collision-free mapping.
 *
 * @type {Readonly<Record<string, StaticToolMapping>>}
 */
const CANONICAL_TOOL_MAPPINGS = Object.freeze({
  // Papers & Library (Read + Write)
  search_papers: {
    operationId: 'paper.search',
    path: ['paper', 'search'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'query', description: 'Optional search query' }],
  },
  get_paper_details: {
    operationId: 'paper.get',
    path: ['paper', 'get'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  get_paper_brief: {
    operationId: 'paper.brief',
    path: ['paper', 'brief'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  get_papers_brief: {
    operationId: 'paper.briefs',
    path: ['paper', 'briefs'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperIds', description: 'Paper IDs', variadic: true }],
  },
  get_paper_outline: {
    operationId: 'paper.outline',
    path: ['paper', 'outline'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  read_paper_content: {
    operationId: 'paper.read',
    path: ['paper', 'read'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  list_paper_references: {
    operationId: 'paper.references',
    path: ['paper', 'references'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  export_citations: {
    operationId: 'paper.export_citations',
    path: ['paper', 'export-citations'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperIds', description: 'Paper IDs to export', variadic: true }],
  },
  import_pdfs: {
    operationId: 'paper.import',
    path: ['paper', 'import'],
    writeClass: 'A',
    profiles: ['full', 'core'],
    supportsJsonl: true,
    positionals: [{ name: 'paths', description: 'PDF file paths', variadic: true }],
  },
  update_paper: {
    operationId: 'paper.update',
    path: ['paper', 'update'],
    writeClass: 'B',
    profiles: ['full', 'core'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  batch_update_papers: {
    operationId: 'paper.batch_update',
    path: ['paper', 'batch-update'],
    writeClass: 'B',
    profiles: ['full'],
    supportsJsonl: true,
  },
  set_paper_categories: {
    operationId: 'paper.set_categories',
    path: ['paper', 'set-categories'],
    writeClass: 'B',
    profiles: ['full'],
  },
  set_papers_rag_enabled: {
    operationId: 'paper.set_rag',
    path: ['paper', 'set-rag'],
    writeClass: 'B',
    profiles: ['full'],
  },
  preview_delete_papers: {
    operationId: 'paper.preview_delete',
    path: ['paper', 'preview-delete'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperIds', description: 'Paper IDs to preview deletion', variadic: true }],
  },
  delete_papers: {
    operationId: 'paper.delete',
    path: ['paper', 'delete'],
    writeClass: 'C',
    profiles: ['full'],
    positionals: [{ name: 'paperIds', description: 'Paper IDs to delete', variadic: true }],
  },
  find_duplicate_papers: {
    operationId: 'paper.duplicates',
    path: ['paper', 'duplicates'],
    writeClass: 'read',
    profiles: ['full'],
  },
  merge_duplicate_papers: {
    operationId: 'paper.merge',
    path: ['paper', 'merge'],
    writeClass: 'C',
    profiles: ['full'],
    supportsJsonl: true,
  },
  extract_paper_references: {
    operationId: 'paper.extract_refs',
    path: ['paper', 'extract-refs'],
    writeClass: 'A',
    profiles: ['full'],
    supportsJsonl: true,
  },
  list_missing_cited_papers: {
    operationId: 'paper.missing_cited',
    path: ['paper', 'missing-cited'],
    writeClass: 'read',
    profiles: ['full'],
  },
  get_library_overview: {
    operationId: 'library.overview',
    path: ['library', 'overview'],
    writeClass: 'read',
    profiles: ['full', 'core'],
  },

  // Categories
  list_categories: {
    operationId: 'category.list',
    path: ['category', 'list'],
    writeClass: 'read',
    profiles: ['full', 'core'],
  },
  manage_category: {
    operationId: 'category.manage',
    path: ['category', 'manage'],
    writeClass: 'B',
    profiles: ['full'],
  },
  set_category_rag_enabled: {
    operationId: 'category.rag',
    path: ['category', 'rag'],
    writeClass: 'B',
    profiles: ['full'],
  },

  // RAG Search & Indexing (Batch C)
  search_knowledge_base: {
    operationId: 'rag.search',
    path: ['rag', 'search'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'query', description: 'Search query', required: true }],
  },
  list_rag_index_statuses: {
    operationId: 'rag.list_index_statuses',
    path: ['index', 'status'],
    writeClass: 'read',
    profiles: ['full', 'core'],
  },
  preview_batch_index_papers: {
    operationId: 'rag.preview_batch_index',
    path: ['index', 'preview'],
    writeClass: 'read',
    profiles: ['full'],
  },
  index_papers: {
    operationId: 'rag.index_papers',
    path: ['index', 'run'],
    writeClass: 'A',
    profiles: ['full', 'core'],
    supportsJsonl: true,
    positionals: [{ name: 'paperIds', description: 'Paper IDs to index', variadic: true }],
  },
  clear_paper_rag_indexes: {
    operationId: 'rag.clear_paper_indexes',
    path: ['index', 'clear'],
    writeClass: 'A',
    profiles: ['full'],
    positionals: [{ name: 'paperIds', description: 'Paper IDs to clear', variadic: true }],
  },

  // MinerU Parsing & Figures (Batch D1 + Baseline)
  list_paper_figures_and_tables: {
    operationId: 'mineru.figures',
    path: ['mineru', 'figures'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  read_paper_figure: {
    operationId: 'mineru.figure',
    path: ['mineru', 'figure'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [
      { name: 'paperId', description: 'Paper ID', required: true },
      { name: 'blockId', description: 'Optional MinerU figure/table block ID' },
    ],
  },
  trigger_mineru_parse: {
    operationId: 'mineru.parse',
    path: ['mineru', 'parse'],
    writeClass: 'A',
    profiles: ['full', 'core'],
    supportsJsonl: true,
    positionals: [{ name: 'paperIds', description: 'Paper IDs to parse', variadic: true }],
  },
  calibrate_mineru_status: {
    operationId: 'mineru.calibrate',
    path: ['mineru', 'calibrate'],
    writeClass: 'A',
    profiles: ['full'],
  },

  // Document Overview (Batch D1 + Baseline)
  get_document_overview: {
    operationId: 'overview.get',
    path: ['overview', 'get'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  estimate_document_overview: {
    operationId: 'overview.estimate',
    path: ['overview', 'estimate'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  generate_document_overview: {
    operationId: 'overview.generate',
    path: ['overview', 'generate'],
    writeClass: 'A',
    profiles: ['full'],
    supportsJsonl: true,
    positionals: [{ name: 'paperId', description: 'Optional single paper ID' }],
  },
  export_overview_to_note: {
    operationId: 'overview.export_note',
    path: ['overview', 'export-note'],
    writeClass: 'A',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },

  // Async Jobs (Batch D1)
  get_index_job_status: {
    operationId: 'job.status',
    path: ['job', 'status'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'jobId', description: 'Job ID' }],
  },
  cancel_index_job: {
    operationId: 'job.cancel',
    path: ['job', 'cancel'],
    writeClass: 'A',
    profiles: ['full', 'core'],
    positionals: [{ name: 'jobId', description: 'Job ID', required: true }],
  },

  // Notes & Governance (Baseline + Batch D2)
  search_notes: {
    operationId: 'note.search',
    path: ['note', 'search'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'query', description: 'Optional search query' }],
  },
  get_note: {
    operationId: 'note.get',
    path: ['note', 'get'],
    writeClass: 'read',
    profiles: ['full', 'core'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },
  create_note: {
    operationId: 'note.create',
    path: ['note', 'create'],
    writeClass: 'A',
    profiles: ['full', 'core'],
  },
  update_note: {
    operationId: 'note.update',
    path: ['note', 'update'],
    writeClass: 'C',
    profiles: ['full', 'core'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },
  delete_note: {
    operationId: 'note.delete',
    path: ['note', 'delete'],
    writeClass: 'B',
    profiles: ['full'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },
  list_note_tags: {
    operationId: 'note.tags',
    path: ['note', 'tags'],
    writeClass: 'read',
    profiles: ['full'],
  },
  list_note_folders: {
    operationId: 'note.folders',
    path: ['note', 'folders'],
    writeClass: 'read',
    profiles: ['full'],
  },
  create_note_folder: {
    operationId: 'note.create_folder',
    path: ['note', 'create-folder'],
    writeClass: 'A',
    profiles: ['full'],
    positionals: [{ name: 'name', description: 'Folder name', required: true }],
  },
  rename_note_folder: {
    operationId: 'note.rename_folder',
    path: ['note', 'rename-folder'],
    writeClass: 'B',
    profiles: ['full'],
  },
  delete_note_folder: {
    operationId: 'note.delete_folder',
    path: ['note', 'delete-folder'],
    writeClass: 'B',
    profiles: ['full'],
    positionals: [{ name: 'folderId', description: 'Folder ID', required: true }],
  },
  get_notes_index_status: {
    operationId: 'note.index_status',
    path: ['note', 'index-status'],
    writeClass: 'read',
    profiles: ['full'],
  },
  rebuild_notes_index: {
    operationId: 'note.rebuild_index',
    path: ['note', 'rebuild-index'],
    writeClass: 'A',
    profiles: ['full'],
    supportsJsonl: true,
  },
  list_note_trash: {
    operationId: 'note.trash',
    path: ['note', 'trash'],
    writeClass: 'read',
    profiles: ['full'],
  },
  restore_note: {
    operationId: 'note.restore',
    path: ['note', 'restore'],
    writeClass: 'A',
    profiles: ['full'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },
  list_note_revisions: {
    operationId: 'note.revisions',
    path: ['note', 'revisions'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },
  get_note_backlinks: {
    operationId: 'note.backlinks',
    path: ['note', 'backlinks'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'noteId', description: 'Note ID', required: true }],
  },

  // Annotations, QA Sessions, Comparison Matrices & Bookmarks (Baseline + Batch D2)
  list_annotations: {
    operationId: 'annotation.list',
    path: ['annotation', 'list'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Optional Paper ID' }],
  },
  manage_annotations: {
    operationId: 'annotation.manage',
    path: ['annotation', 'manage'],
    writeClass: 'B',
    profiles: ['full'],
  },
  list_qa_sessions: {
    operationId: 'qa.list',
    path: ['qa', 'list'],
    writeClass: 'read',
    profiles: ['full'],
  },
  get_qa_session: {
    operationId: 'qa.get',
    path: ['qa', 'get'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'sessionId', description: 'QA session ID', required: true }],
  },
  manage_qa_sessions: {
    operationId: 'qa.manage',
    path: ['qa', 'manage'],
    writeClass: 'C',
    profiles: ['full'],
  },
  list_comparison_matrices: {
    operationId: 'matrix.list',
    path: ['matrix', 'list'],
    writeClass: 'read',
    profiles: ['full'],
  },
  manage_comparison_matrix: {
    operationId: 'matrix.manage',
    path: ['matrix', 'manage'],
    writeClass: 'B',
    profiles: ['full'],
  },
  list_pdf_bookmarks: {
    operationId: 'bookmark.list',
    path: ['bookmark', 'list'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  manage_pdf_bookmarks: {
    operationId: 'bookmark.manage',
    path: ['bookmark', 'manage'],
    writeClass: 'B',
    profiles: ['full'],
  },

  // Knowledge Graph
  get_paper_graph_neighbors: {
    operationId: 'graph.neighbors',
    path: ['graph', 'neighbors'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  get_library_graph_summary: {
    operationId: 'graph.summary',
    path: ['graph', 'summary'],
    writeClass: 'read',
    profiles: ['full'],
  },
  list_graph_relations: {
    operationId: 'graph.relations',
    path: ['graph', 'relations'],
    writeClass: 'read',
    profiles: ['full'],
  },
  manage_graph_relation: {
    operationId: 'graph.manage_relation',
    path: ['graph', 'manage-relation'],
    writeClass: 'B',
    profiles: ['full'],
  },
  list_author_aliases: {
    operationId: 'graph.author_aliases',
    path: ['graph', 'author-aliases'],
    writeClass: 'read',
    profiles: ['full'],
  },
  manage_author_alias: {
    operationId: 'graph.manage_author_alias',
    path: ['graph', 'manage-author-alias'],
    writeClass: 'B',
    profiles: ['full'],
  },

  // Zotero
  zotero_list_collections: {
    operationId: 'zotero.collections',
    path: ['zotero', 'collections'],
    writeClass: 'read',
    profiles: ['full'],
  },
  zotero_search_items: {
    operationId: 'zotero.search',
    path: ['zotero', 'search'],
    writeClass: 'read',
    profiles: ['full'],
  },
  zotero_preview_sync: {
    operationId: 'zotero.preview_sync',
    path: ['zotero', 'preview-sync'],
    writeClass: 'read',
    profiles: ['full'],
  },
  paperquay_sync_from_zotero: {
    operationId: 'zotero.sync',
    path: ['zotero', 'sync'],
    writeClass: 'A',
    profiles: ['full'],
    supportsJsonl: true,
  },
  zotero_list_related_notes: {
    operationId: 'zotero.notes',
    path: ['zotero', 'notes'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'itemKey', description: 'Zotero item key', required: true }],
  },

  // Attachments & PDF Naming
  preview_attachment_change: {
    operationId: 'attachment.preview',
    path: ['attachment', 'preview'],
    writeClass: 'read',
    profiles: ['full'],
  },
  inspect_pdf_identity: {
    operationId: 'attachment.inspect',
    path: ['attachment', 'inspect'],
    writeClass: 'read',
    profiles: ['full'],
  },
  attach_original_pdf: {
    operationId: 'attachment.attach_original',
    path: ['attachment', 'attach-original'],
    writeClass: 'A',
    profiles: ['full'],
  },
  replace_original_pdf: {
    operationId: 'attachment.replace_original',
    path: ['attachment', 'replace-original'],
    writeClass: 'C',
    profiles: ['full'],
  },
  remove_original_pdf: {
    operationId: 'attachment.remove_original',
    path: ['attachment', 'remove-original'],
    writeClass: 'C',
    profiles: ['full'],
  },
  relocate_attachment: {
    operationId: 'attachment.relocate',
    path: ['attachment', 'relocate'],
    writeClass: 'B',
    profiles: ['full'],
  },
  swap_pdf_roles: {
    operationId: 'attachment.swap_roles',
    path: ['attachment', 'swap-roles'],
    writeClass: 'C',
    profiles: ['full'],
  },
  demote_original_pdf: {
    operationId: 'attachment.demote_original',
    path: ['attachment', 'demote-original'],
    writeClass: 'B',
    profiles: ['full'],
  },
  set_primary_pdf: {
    operationId: 'attachment.set_primary',
    path: ['attachment', 'set-primary'],
    writeClass: 'B',
    profiles: ['full'],
  },
  attach_version_pdf: {
    operationId: 'attachment.attach_version',
    path: ['attachment', 'attach-version'],
    writeClass: 'A',
    profiles: ['full'],
  },
  update_version_pdf: {
    operationId: 'attachment.update_version',
    path: ['attachment', 'update-version'],
    writeClass: 'B',
    profiles: ['full'],
  },
  remove_version_pdf: {
    operationId: 'attachment.remove_version',
    path: ['attachment', 'remove-version'],
    writeClass: 'B',
    profiles: ['full'],
  },
  attach_supplementary_pdf: {
    operationId: 'attachment.attach_supplementary',
    path: ['attachment', 'attach-supplementary'],
    writeClass: 'A',
    profiles: ['full'],
  },
  remove_supplementary_pdf: {
    operationId: 'attachment.remove_supplementary',
    path: ['attachment', 'remove-supplementary'],
    writeClass: 'B',
    profiles: ['full'],
  },
  attach_translated_pdf: {
    operationId: 'attachment.attach_translated',
    path: ['attachment', 'attach-translated'],
    writeClass: 'A',
    profiles: ['full'],
  },
  update_translated_pdf: {
    operationId: 'attachment.update_translated',
    path: ['attachment', 'update-translated'],
    writeClass: 'B',
    profiles: ['full'],
  },
  replace_translated_pdf: {
    operationId: 'attachment.replace_translated',
    path: ['attachment', 'replace-translated'],
    writeClass: 'C',
    profiles: ['full'],
  },
  remove_translated_pdf: {
    operationId: 'attachment.remove_translated',
    path: ['attachment', 'remove-translated'],
    writeClass: 'B',
    profiles: ['full'],
  },
  preview_pdf_filename_normalization: {
    operationId: 'attachment.preview_normalize',
    path: ['attachment', 'preview-normalize'],
    writeClass: 'read',
    profiles: ['full'],
  },
  normalize_pdf_filenames: {
    operationId: 'attachment.normalize',
    path: ['attachment', 'normalize'],
    writeClass: 'C',
    profiles: ['full'],
    supportsJsonl: true,
  },
  list_attachment_history: {
    operationId: 'attachment.history',
    path: ['attachment', 'history'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },
  find_pdf_candidates: {
    operationId: 'attachment.candidates',
    path: ['attachment', 'candidates'],
    writeClass: 'read',
    profiles: ['full'],
    positionals: [{ name: 'paperId', description: 'Paper ID', required: true }],
  },

  // Storage Governance (Batch D3)
  audit_storage: {
    operationId: 'storage.audit',
    path: ['storage', 'audit'],
    writeClass: 'read',
    profiles: ['full'],
  },
  reclaim_storage: {
    operationId: 'storage.reclaim',
    path: ['storage', 'reclaim'],
    writeClass: 'C',
    profiles: ['full'],
    supportsJsonl: true,
  },

  // Diagnostics, Settings, Backup & Saved Views (Batch D4)
  inspect_runtime_diagnostics: {
    operationId: 'doctor.runtime',
    path: ['doctor', 'runtime'],
    writeClass: 'read',
    profiles: ['full', 'core'],
  },
  get_app_settings: {
    operationId: 'settings.get',
    path: ['settings', 'get'],
    writeClass: 'read',
    profiles: ['full', 'core'],
  },
  update_app_settings: {
    operationId: 'settings.set',
    path: ['settings', 'set'],
    writeClass: 'B',
    profiles: ['full'],
  },
  estimate_backup: {
    operationId: 'backup.estimate',
    path: ['backup', 'estimate'],
    writeClass: 'read',
    profiles: ['full'],
  },
  export_backup: {
    operationId: 'backup.export',
    path: ['backup', 'export'],
    writeClass: 'C',
    profiles: ['full'],
    supportsJsonl: true,
  },
  list_saved_views: {
    operationId: 'view.list',
    path: ['view', 'list'],
    writeClass: 'read',
    profiles: ['full'],
  },
  manage_saved_views: {
    operationId: 'view.manage',
    path: ['view', 'manage'],
    writeClass: 'B',
    profiles: ['full'],
  },
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Convert camelCase / snake_case parameter name to kebab-case CLI flag name.
 * @param {string} name
 * @returns {string}
 */
function toKebabCase(name) {
  return String(name || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}

/**
 * Extract a concise first-sentence summary from a tool description.
 * @param {string} description
 * @param {string} fallback
 * @returns {string}
 */
function summarizeDescription(description, fallback) {
  const cleaned = String(description || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  const dotIdx = cleaned.indexOf('. ');
  const sentence = dotIdx > 0 && dotIdx <= 160 ? cleaned.slice(0, dotIdx + 1) : cleaned;
  return sentence.length <= 160 ? sentence : `${sentence.slice(0, 157)}...`;
}

/**
 * Strip pure MCP protocol parameters (e.g. `allowWhileAppRunning`) from a JSON Schema
 * to produce the transport-neutral CLI schema projection.
 *
 * @param {Record<string, any>} inputSchema
 * @returns {Record<string, any>}
 */
function stripMcpOnlySchemaParams(inputSchema) {
  if (!isPlainObject(inputSchema)) {
    return { type: 'object', properties: {} };
  }
  const rawProps = isPlainObject(inputSchema.properties) ? inputSchema.properties : {};
  /** @type {Record<string, any>} */
  const filteredProps = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    if (MCP_ONLY_PARAM_SET.has(key)) continue;
    filteredProps[key] = propSchema;
  }

  /** @type {Record<string, any>} */
  const out = {
    ...inputSchema,
    type: inputSchema.type || 'object',
    properties: filteredProps,
  };
  if (Array.isArray(inputSchema.required)) {
    const filteredRequired = inputSchema.required.filter(
      (req) => typeof req === 'string' && !MCP_ONLY_PARAM_SET.has(req),
    );
    if (filteredRequired.length > 0) {
      out.required = filteredRequired;
    } else {
      delete out.required;
    }
  }
  return out;
}

/**
 * Map a JSON Schema property type to a canonical `CliFlagSpec['type']`.
 * @param {Record<string, any>} propSchema
 * @returns {'string' | 'number' | 'boolean' | 'array' | 'json'}
 */
function mapSchemaToFlagType(propSchema) {
  if (!isPlainObject(propSchema)) return 'string';
  const types = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
  if (types.includes('array')) return 'array';
  if (types.includes('object')) return 'json';
  if (types.includes('boolean') && types.length === 1) return 'boolean';
  if ((types.includes('integer') || types.includes('number')) && !types.includes('string')) return 'number';
  return 'string';
}

/**
 * Derive `cliMeta.flags` from a filtered business `inputSchema`, excluding MCP-only params.
 * @param {Record<string, any>} cliInputSchema
 * @returns {Array<{
 *   name: string;
 *   paramName: string;
 *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
 *   description?: string;
 *   required?: boolean;
 *   default?: unknown;
 *   enum?: readonly unknown[];
 * }>}
 */
function deriveCliFlagsFromSchema(cliInputSchema) {
  const properties = isPlainObject(cliInputSchema?.properties) ? cliInputSchema.properties : {};
  const requiredSet = new Set(Array.isArray(cliInputSchema?.required) ? cliInputSchema.required : []);
  /** @type {Array<{
   *   name: string;
   *   paramName: string;
   *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
   *   description?: string;
   *   required?: boolean;
   *   default?: unknown;
   *   enum?: readonly unknown[];
   * }>} */
  const flags = [];

  for (const [paramName, rawSchema] of Object.entries(properties)) {
    if (MCP_ONLY_PARAM_SET.has(paramName)) continue;
    const propSchema = isPlainObject(rawSchema) ? rawSchema : {};
    /** @type {{
     *   name: string;
     *   paramName: string;
     *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
     *   description?: string;
     *   required?: boolean;
     *   default?: unknown;
     *   enum?: readonly unknown[];
     * }} */
    const flag = {
      name: toKebabCase(paramName),
      paramName,
      type: mapSchemaToFlagType(propSchema),
    };
    if (typeof propSchema.description === 'string' && propSchema.description.trim()) {
      flag.description = propSchema.description.trim();
    }
    if (requiredSet.has(paramName)) {
      flag.required = true;
    }
    if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
      flag.default = propSchema.default;
    }
    if (Array.isArray(propSchema.enum)) {
      flag.enum = [...propSchema.enum];
    }
    flags.push(flag);
  }

  return flags;
}

/**
 * Fallback deterministic `operationId` and `cliMeta.path` for any newly registered
 * tool that is not yet in `CANONICAL_TOOL_MAPPINGS` or a domain `*_OPERATION_DEFINITIONS`.
 *
 * @param {string} toolName
 * @param {string} domain
 * @returns {{ operationId: string; path: string[] }}
 */
function deriveFallbackIdentity(toolName, domain) {
  const cleanDomain = toKebabCase(domain || 'tool').replace(/-write$/i, '') || 'tool';
  const parts = String(toolName || '').trim().split('_').filter(Boolean);
  if (parts.length <= 1) {
    const seg = toKebabCase(toolName) || 'run';
    return {
      operationId: `${cleanDomain}.${seg.replace(/-/g, '_')}`,
      path: [cleanDomain, seg],
    };
  }
  const kebabAll = parts.map((p) => p.toLowerCase()).join('-');
  return {
    operationId: `${cleanDomain}.${parts.join('_').toLowerCase()}`,
    path: [cleanDomain, kebabAll],
  };
}

/**
 * Infer writeClass when neither a domain operation definition nor a canonical mapping
 * specifies one.
 *
 * @param {boolean} readOnly
 * @param {Record<string, any>} annotations
 * @param {string | undefined} explicitWriteClass
 * @returns {'read' | 'A' | 'B' | 'C'}
 */
function inferWriteClass(readOnly, annotations, explicitWriteClass) {
  if (readOnly) return 'read';
  if (explicitWriteClass === 'A' || explicitWriteClass === 'B' || explicitWriteClass === 'C') {
    return explicitWriteClass;
  }
  if (annotations?.destructiveHint === true) return 'C';
  if (annotations?.idempotentHint === true) return 'B';
  return 'A';
}

/**
 * Collect any exported `*_OPERATION_DEFINITIONS` arrays from a list of modules or arrays.
 * @param {unknown[]} sources
 * @returns {Array<Record<string, any>>}
 */
function collectOperationDefinitions(sources) {
  /** @type {Array<Record<string, any>>} */
  const collected = [];
  for (const source of sources) {
    if (!source) continue;
    if (Array.isArray(source)) {
      for (const item of source) {
        if (isPlainObject(item) && typeof item.operationId === 'string') {
          collected.push(item);
        }
      }
      continue;
    }
    if (isPlainObject(source)) {
      if (typeof source.operationId === 'string' && isPlainObject(source.mcpMeta)) {
        collected.push(source);
        continue;
      }
      for (const [exportName, exportVal] of Object.entries(source)) {
        if (!exportName.endsWith('_OPERATION_DEFINITIONS') && exportName !== 'OPERATION_DEFINITIONS') {
          continue;
        }
        if (Array.isArray(exportVal)) {
          for (const item of exportVal) {
            if (isPlainObject(item) && typeof item.operationId === 'string') {
              collected.push(item);
            }
          }
        }
      }
    }
  }
  return collected;
}

/**
 * Build the unified transport-neutral `OperationCatalog` covering all registered
 * PaperQuay tools and domain operation definitions.
 *
 * @param {{
 *   mcpToolsModule?: Record<string, any>;
 *   extraOperations?: Array<Record<string, any>>;
 *   domainModules?: Array<Record<string, any>>;
 * }} [options]
 * @returns {import('./operationCatalog.cjs').OperationCatalog}
 */
function buildUnifiedCatalog(options = {}) {
  const mcpTools = options.mcpToolsModule || defaultMcpTools;
  const tools = Array.isArray(mcpTools.TOOLS) ? mcpTools.TOOLS : [];
  const toolAnnotations = isPlainObject(mcpTools.TOOL_ANNOTATIONS) ? mcpTools.TOOL_ANNOTATIONS : {};
  const toolDescriptors = Array.isArray(mcpTools.TOOL_DESCRIPTORS) ? mcpTools.TOOL_DESCRIPTORS : [];
  const descriptorByName = new Map(toolDescriptors.map((d) => [d.name, d]));

  const defaultDomainSources = [
    ragIndexWriteDomain,
    mcpTools,
  ];
  const explicitOpDefs = collectOperationDefinitions([
    ...defaultDomainSources,
    ...(Array.isArray(options.domainModules) ? options.domainModules : []),
    ...(Array.isArray(options.extraOperations) ? options.extraOperations : []),
  ]);

  /** @type {Map<string, Record<string, any>>} */
  const explicitOpByMcpName = new Map();
  for (const opDef of explicitOpDefs) {
    const mcpName = opDef?.mcpMeta?.name;
    if (typeof mcpName === 'string' && mcpName.trim()) {
      explicitOpByMcpName.set(mcpName.trim(), opDef);
    }
  }

  /** @type {Set<string>} */
  const usedOperationIds = new Set();
  /** @type {Set<string>} */
  const usedCliPaths = new Set();
  /** @type {Array<import('./operationCatalog.cjs').NormalizedOperationDefinition>} */
  const unifiedOperations = [];

  /** @param {Record<string, any>} tool */
  function registerFromMcpTool(tool) {
    const toolName = String(tool.name || '').trim();
    if (!toolName) return;

    const descriptor = descriptorByName.get(toolName) || null;
    const explicitOp = explicitOpByMcpName.get(toolName) || null;
    const canonical = CANONICAL_TOOL_MAPPINGS[toolName] || null;
    const annotations = isPlainObject(tool.annotations)
      ? tool.annotations
      : (isPlainObject(toolAnnotations[toolName])
        ? toolAnnotations[toolName]
        : (isPlainObject(explicitOp?.mcpMeta?.annotations) ? explicitOp.mcpMeta.annotations : { readOnlyHint: true }));

    const readOnly = annotations.readOnlyHint !== false;
    const domain = String(explicitOp?.domain || descriptor?.domain || 'general').trim() || 'general';
    const writeClass = inferWriteClass(
      readOnly,
      annotations,
      explicitOp?.writeClass || descriptor?.writeClass || canonical?.writeClass,
    );

    const rawSchema = isPlainObject(tool.inputSchema)
      ? tool.inputSchema
      : (isPlainObject(explicitOp?.inputSchema) ? explicitOp.inputSchema : { type: 'object', properties: {} });
    const mcpAcceptsAllowWhileAppRunning = Boolean(
      isPlainObject(rawSchema.properties) &&
      Object.prototype.hasOwnProperty.call(rawSchema.properties, 'allowWhileAppRunning'),
    );
    const cliInputSchema = stripMcpOnlySchemaParams(rawSchema);
    const cliFlags = deriveCliFlagsFromSchema(cliInputSchema);

    const fallback = deriveFallbackIdentity(toolName, domain);
    let operationId = String(
      explicitOp?.operationId || descriptor?.operationId || canonical?.operationId || fallback.operationId,
    ).trim();
    while (usedOperationIds.has(operationId)) {
      operationId = `${operationId}_alt`;
    }

    const rawCliPath = Array.isArray(explicitOp?.cliMeta?.path) && explicitOp.cliMeta.path.length > 0
      ? [...explicitOp.cliMeta.path]
      : (Array.isArray(descriptor?.cliMeta?.path) && descriptor.cliMeta.path.length > 0
        ? [...descriptor.cliMeta.path]
        : (Array.isArray(canonical?.path) && canonical.path.length > 0
          ? [...canonical.path]
          : [...fallback.path]));
    let cliPath = rawCliPath.map((seg) => String(seg).trim()).filter(Boolean);
    let cliPathKey = cliPath.join(' ');
    if (usedCliPaths.has(cliPathKey)) {
      cliPath = [cliPath[0] || domain, toKebabCase(toolName)];
      cliPathKey = cliPath.join(' ');
    }

    const positionals = Array.isArray(explicitOp?.cliMeta?.positionals) && explicitOp.cliMeta.positionals.length > 0
      ? explicitOp.cliMeta.positionals
      : (Array.isArray(canonical?.positionals) ? canonical.positionals : []);

    const supportsJsonl = Boolean(
      explicitOp?.cliMeta?.supportsJsonl === true ||
      descriptor?.cliMeta?.supportsJsonl === true ||
      canonical?.supportsJsonl === true,
    );

    const profiles = Array.isArray(explicitOp?.mcpMeta?.profiles) && explicitOp.mcpMeta.profiles.length > 0
      ? [...explicitOp.mcpMeta.profiles]
      : (Array.isArray(canonical?.profiles) && canonical.profiles.length > 0
        ? [...canonical.profiles]
        : ['full']);

    const description = String(
      tool.description || explicitOp?.mcpMeta?.description || `${toolName} operation`,
    ).trim();
    const summary = String(
      explicitOp?.cliMeta?.summary ||
      descriptor?.cliMeta?.summary ||
      summarizeDescription(description, `${cliPath.join(' ')} (${toolName})`),
    ).trim();

    /**
     * Unified business validator: strips MCP-only params if passed via CLI and validates
     * against the registered MCP schema (or explicit operation validator).
     * @param {unknown} rawInput
     * @param {import('./operationCatalog.cjs').OperationContext} [ctx]
     */
    const validator = (rawInput, ctx) => {
      const source = rawInput === undefined ? {} : rawInput;
      if (!isPlainObject(source)) {
        throw createOperationError('INVALID_ARGS', 'Operation input must be a JSON object', {
          operationId,
        });
      }

      if (ctx?.transport === 'cli') {
        for (const forbidden of MCP_ONLY_PARAM_NAMES) {
          if (Object.prototype.hasOwnProperty.call(source, forbidden)) {
            throw createOperationError(
              'INVALID_ARGS',
              `MCP-only parameter "${forbidden}" is not accepted by CLI; use --allow-parallel instead`,
              { operationId, parameter: forbidden },
            );
          }
        }
      }

      const validated = typeof mcpTools.validateToolArguments === 'function'
        ? mcpTools.validateToolArguments(toolName, source)
        : { ...source };
      const withDefaults = typeof mcpTools.applySchemaDefaults === 'function'
        ? mcpTools.applySchemaDefaults(toolName, validated)
        : validated;

      if (typeof explicitOp?.validator === 'function') {
        return explicitOp.validator(withDefaults, ctx);
      }
      return withDefaults;
    };

    /**
     * Unified handler: preserves `ctx.signal` / `ctx.onProgress` / `ctx.passwordProvider`
     * and injects `allowWhileAppRunning` at the transport boundary when `ctx.allowParallel` is set.
     * @param {import('./operationCatalog.cjs').OperationContext} ctx
     * @param {unknown} validatedInput
     */
    const handler = async (ctx, validatedInput) => {
      const service = ctx?.service;
      if (!service) {
        throw createOperationError(
          'INTERNAL_ERROR',
          `Operation ${operationId} requires ctx.service`,
          { operationId },
        );
      }

      /** @type {Record<string, any>} */
      const execArgs = isPlainObject(validatedInput) ? { ...validatedInput } : {};

      if (!readOnly && mcpAcceptsAllowWhileAppRunning && ctx?.allowParallel === true) {
        execArgs.allowWhileAppRunning = true;
      }

      if (descriptor && typeof descriptor.handler === 'function') {
        return descriptor.handler(service, execArgs, ctx);
      }

      if (typeof explicitOp?.handler === 'function') {
        return explicitOp.handler(ctx, execArgs);
      }

      if (typeof mcpTools.createToolHandlers === 'function') {
        const handlers = mcpTools.createToolHandlers(service);
        if (typeof handlers[toolName] === 'function') {
          return handlers[toolName](execArgs, ctx);
        }
      }

      throw createOperationError(
        'INTERNAL_ERROR',
        `No executable handler found for operation ${operationId} (${toolName})`,
        { operationId, toolName },
      );
    };

    usedOperationIds.add(operationId);
    usedCliPaths.add(cliPathKey);

    unifiedOperations.push(
      defineOperation({
        operationId,
        domain,
        readOnly,
        writeClass,
        inputSchema: cliInputSchema,
        mcpMeta: {
          name: toolName,
          description,
          annotations: { ...annotations, readOnlyHint: readOnly },
          profiles: /** @type {('full' | 'core')[]} */ (profiles),
        },
        cliMeta: {
          path: cliPath,
          summary,
          positionals: /** @type {any} */ (positionals),
          flags: cliFlags,
          supportsJsonl,
        },
        validator,
        handler,
      }),
    );
  }

  for (const tool of tools) {
    registerFromMcpTool(tool);
  }

  // Register any extra domain operations not yet listed in `mcpTools.TOOLS`
  // (e.g. during incremental Wave 2 development or custom test catalogs).
  const registeredMcpNames = new Set(unifiedOperations.map((op) => op.mcpMeta.name));
  for (const opDef of explicitOpDefs) {
    const mcpName = opDef?.mcpMeta?.name;
    if (typeof mcpName !== 'string' || !mcpName.trim() || registeredMcpNames.has(mcpName.trim())) {
      continue;
    }

    const cliInputSchema = stripMcpOnlySchemaParams(opDef.inputSchema);
    const cliFlags = deriveCliFlagsFromSchema(cliInputSchema);
    const readOnly = opDef.readOnly === true;
    const rawProps = isPlainObject(opDef.inputSchema?.properties) ? opDef.inputSchema.properties : {};
    const acceptsAllowWhileAppRunning = Object.prototype.hasOwnProperty.call(rawProps, 'allowWhileAppRunning');

    const wrappedHandler = async (
      /** @type {import('./operationCatalog.cjs').OperationContext} */ ctx,
      /** @type {unknown} */ input,
    ) => {
      /** @type {Record<string, any>} */
      const execArgs = isPlainObject(input) ? { ...input } : {};
      if (!readOnly && acceptsAllowWhileAppRunning && ctx?.allowParallel === true) {
        execArgs.allowWhileAppRunning = true;
      }
      return opDef.handler(ctx, execArgs);
    };

    unifiedOperations.push(
      defineOperation({
        operationId: opDef.operationId,
        domain: opDef.domain,
        readOnly,
        writeClass: opDef.writeClass,
        inputSchema: cliInputSchema,
        mcpMeta: {
          name: opDef.mcpMeta.name,
          description: opDef.mcpMeta.description,
          annotations: { ...opDef.mcpMeta.annotations, readOnlyHint: readOnly },
          profiles: opDef.mcpMeta.profiles ? [...opDef.mcpMeta.profiles] : ['full'],
        },
        cliMeta: {
          path: [...opDef.cliMeta.path],
          summary: opDef.cliMeta.summary,
          positionals: opDef.cliMeta.positionals ? [...opDef.cliMeta.positionals] : [],
          flags: cliFlags,
          supportsJsonl: opDef.cliMeta.supportsJsonl === true,
        },
        validator: (rawInput, ctx) => {
          const source = rawInput === undefined ? {} : rawInput;
          if (!isPlainObject(source)) {
            throw createOperationError('INVALID_ARGS', 'Operation input must be a JSON object', {
              operationId: opDef.operationId,
            });
          }
          if (ctx?.transport === 'cli') {
            for (const forbidden of MCP_ONLY_PARAM_NAMES) {
              if (Object.prototype.hasOwnProperty.call(source, forbidden)) {
                throw createOperationError(
                  'INVALID_ARGS',
                  `MCP-only parameter "${forbidden}" is not accepted by CLI; use --allow-parallel instead`,
                  { operationId: opDef.operationId, parameter: forbidden },
                );
              }
            }
          }
          return typeof opDef.validator === 'function' ? opDef.validator(source, ctx) : source;
        },
        handler: wrappedHandler,
      }),
    );
    registeredMcpNames.add(mcpName.trim());
  }

  return createOperationCatalog(unifiedOperations);
}

module.exports = {
  CANONICAL_TOOL_MAPPINGS,
  MCP_ONLY_PARAM_NAMES,
  PATH_ARRAY_PARAM_NAMES,
  buildUnifiedCatalog,
  deriveCliFlagsFromSchema,
  stripMcpOnlySchemaParams,
  toKebabCase,
};
