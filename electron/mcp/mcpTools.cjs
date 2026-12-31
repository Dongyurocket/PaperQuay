'use strict';

/**
 * PaperQuay MCP tool registry.
 *
 * Tool schemas, dispatch, and JSON-RPC message handling live here so contract
 * tests can exercise them without spawning a stdio server. bin/paperquay-mcp.cjs
 * is only the transport: it parses CLI arguments, owns the service instance, and
 * writes JSON-RPC responses to stdout.
 */

const SERVER_NAME = 'paperquay-knowledge-mcp';
const SERVER_VERSION = require('../../package.json').version;
const { NOTES_CHARTER } = require('./notesCharter.cjs');
const { PROMPTS, getPrompt } = require('./prompts.cjs');
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * Negotiate an MCP protocol version with the client while preserving 2024-11-05
 * as the fallback default for older clients and contract tests.
 * @param {unknown} requested
 */
function resolveProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

const ANNOTATIONS_READ_LOCAL = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const ANNOTATIONS_READ_EMBEDDING = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const ANNOTATIONS_WRITE_CREATE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const ANNOTATIONS_WRITE_UPDATE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const ANNOTATIONS_WRITE_DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). When true, writes must carry the version they read (expectedUpdatedAt, expectedCategoryVersions, or previewVersion); a stale version is rejected with PAPER_CONFLICT/NOTE_CONFLICT instead of overwriting. Prefer closing the app when you cannot re-read versions.',
  default: false,
};

const EXPECTED_UPDATED_AT_SCHEMA = {
  type: ['number', 'object'],
  description:
    'The updatedAt value read from get_paper_details/list_categories. Required while PaperQuay is running. A single number applies to one record; an object maps paperId to updatedAt for batch tools. A mismatch is rejected with PAPER_CONFLICT and the current updatedAt.',
};

const pdfAttachments = require('./domains/pdfAttachments.cjs');
const { RAG_INDEX_TOOL_DEFINITIONS } = require('./domains/ragIndexWrite.cjs');
const { SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION } = require('./domains/papersBatchWrite.cjs');
const { INDEX_JOBS_TOOL_DEFINITIONS } = require('./domains/indexJobs.cjs');
const { MINERU_WRITE_TOOL_DEFINITIONS } = require('./domains/mineruWrite.cjs');
const { OVERVIEW_WRITE_TOOL_DEFINITIONS } = require('./domains/overviewWrite.cjs');
const {
  DIAGNOSTICS_TOOL_DEFINITIONS,
  SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR,
  buildServerCapabilitiesResource,
} = require('./domains/diagnostics.cjs');
const { SETTINGS_AND_BACKUP_TOOL_DEFINITIONS } = require('./domains/settingsAndBackup.cjs');
const { NOTES_GOVERNANCE_TOOL_DEFINITIONS } = require('./domains/notesGovernance.cjs');
const { COMPARISON_MATRIX_TOOL_DEFINITIONS } = require('./domains/comparisonMatrix.cjs');
const { PDF_BOOKMARKS_TOOL_DEFINITIONS } = require('./domains/pdfBookmarks.cjs');
const { ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS } = require('./domains/annotationsAndQaWrite.cjs');
const { STORAGE_GOVERNANCE_TOOL_DEFINITIONS } = require('./domains/storageGovernance.cjs');
const { LIBRARY_GOVERNANCE_TOOL_DEFINITIONS } = require('./domains/libraryGovernance.cjs');
const { ATTACHMENT_EXTRAS_TOOL_DEFINITIONS } = require('./domains/attachmentExtras.cjs');
const { ZOTERO_TOOL_DEFINITIONS } = require('./domains/zotero.cjs');
const { SEARCH_KNOWLEDGE_BASE_RERANK_PARAM_SCHEMA } = require('./domains/rag.cjs');

const MCP_PROFILES = Object.freeze(['full', 'core']);

/**
 * High-frequency core tool subset enabled when `PAPERQUAY_MCP_PROFILE=core`.
 * Kept strictly aligned with `CANONICAL_TOOL_MAPPINGS` in `buildUnifiedCatalog.cjs`.
 */
const CORE_PROFILE_TOOL_NAMES = Object.freeze([
  'search_papers',
  'get_paper_details',
  'get_paper_brief',
  'get_paper_outline',
  'read_paper_content',
  'import_pdfs',
  'update_paper',
  'get_library_overview',
  'list_categories',
  'search_knowledge_base',
  'list_rag_index_statuses',
  'index_papers',
  'trigger_mineru_parse',
  'get_index_job_status',
  'cancel_index_job',
  'search_notes',
  'get_note',
  'create_note',
  'update_note',
  'inspect_runtime_diagnostics',
  'get_app_settings',
]);
const CORE_PROFILE_TOOL_SET = new Set(CORE_PROFILE_TOOL_NAMES);

/**
 * Canonical writeClass fallback for baseline write tools that predate inline `writeClass`.
 * @type {Readonly<Record<string, 'A' | 'B' | 'C'>>}
 */
const BASELINE_WRITE_CLASSES = Object.freeze({
  create_note: 'A',
  create_note_folder: 'A',
  import_pdfs: 'A',
  paperquay_sync_from_zotero: 'A',
  attach_original_pdf: 'A',
  attach_version_pdf: 'A',
  attach_supplementary_pdf: 'A',
  attach_translated_pdf: 'A',
  manage_graph_relation: 'B',
  manage_author_alias: 'B',
  delete_note: 'B',
  rename_note_folder: 'B',
  delete_note_folder: 'B',
  manage_category: 'B',
  set_paper_categories: 'B',
  set_papers_rag_enabled: 'B',
  update_paper: 'B',
  batch_update_papers: 'B',
  relocate_attachment: 'B',
  demote_original_pdf: 'B',
  set_primary_pdf: 'B',
  update_version_pdf: 'B',
  remove_version_pdf: 'B',
  remove_supplementary_pdf: 'B',
  update_translated_pdf: 'B',
  remove_translated_pdf: 'B',
  update_note: 'C',
  delete_papers: 'C',
  replace_original_pdf: 'C',
  remove_original_pdf: 'C',
  swap_pdf_roles: 'C',
  replace_translated_pdf: 'C',
  normalize_pdf_filenames: 'C',
});

/**
 * Resolve the active MCP tool profile (`full` default, or `core` via `PAPERQUAY_MCP_PROFILE=core`).
 * @param {unknown} [explicitProfile]
 * @returns {'full' | 'core'}
 */
function resolveMcpProfile(explicitProfile) {
  const raw = typeof explicitProfile === 'string' && explicitProfile.trim()
    ? explicitProfile.trim().toLowerCase()
    : String(process.env.PAPERQUAY_MCP_PROFILE || '').trim().toLowerCase();
  return raw === 'core' ? 'core' : 'full';
}

/**
 * Map a mutating tool's domain & method to its canonical external-write notification scope.
 * @param {string} domain
 * @param {string} method
 * @returns {'library' | 'notes' | 'graph' | 'rag' | 'settings'}
 */
function resolveWriteScope(domain, method) {
  if (domain === 'notes' || domain === 'notesGovernance') return 'notes';
  if (domain === 'annotationsAndQaWrite') {
    return method === 'manageAnnotations' ? 'notes' : 'library';
  }
  if (domain === 'overviewWrite') {
    return method === 'exportOverviewToNote' ? 'notes' : 'rag';
  }
  if (domain === 'ragIndexWrite' || domain === 'indexJobs' || domain === 'storageGovernance') {
    return 'rag';
  }
  if (domain === 'settingsAndBackup') return 'settings';
  if (method === 'manageGraphRelation') return 'graph';
  return 'library';
}
const definitions = [
  {
    name: 'search_papers',
    domain: 'papers',
    method: 'searchPapers',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Search papers in the PaperQuay literature library by title, Chinese title, authors, publication, DOI, itemType, tags (AND/OR/exclude), missingFields, or keywords. Returns categoryIds, affiliations, referenceCount, hasTranslatedPdf, ragEnabled, matchedTotal, hasMore, and nextOffset.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to search in title, author, venue, abstract, or keywords.',
        },
        tag: {
          type: 'string',
          description: 'Filter by a specific tag name.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Filter by multiple tag names (combined according to tagMatchMode).',
        },
        tagMatchMode: {
          type: 'string',
          enum: ['any', 'all'],
          default: 'all',
          description: "How to combine multiple entries in tags: 'all' (AND, default) or 'any' (OR).",
        },
        excludeTags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exclude papers carrying any of these tag names (case-insensitive).',
        },
        tier: {
          type: 'string',
          enum: ['T1', 'T2', 'T3', 'ref', 'archive', 'unassigned'],
          description: 'Filter by a single quality tier (or unassigned for untiered papers).',
        },
        tiers: {
          type: 'array',
          items: { type: 'string', enum: ['T1', 'T2', 'T3', 'ref', 'archive', 'unassigned'] },
          description: 'Filter by multiple quality tiers (OR match, supports unassigned).',
        },
        itemType: {
          type: ['string', 'array'],
          items: { type: 'string' },
          description: 'Filter by one or more item types (e.g. journalArticle, conferencePaper, book, thesis, report).',
        },
        missingFields: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['doi', 'abstract', 'year', 'publication', 'authors', 'affiliation', 'titleZh', 'category', 'references', 'pdf'],
          },
          description: 'Filter papers missing specific metadata/relations for batch audits.',
        },
        missingMode: {
          type: 'string',
          enum: ['any', 'all'],
          default: 'any',
          description: "How to combine missingFields: 'any' (default) matches papers missing at least one listed field; 'all' requires all listed fields to be missing.",
        },
        categoryId: {
          type: 'string',
          description: 'Filter by a category ID (see list_categories). Non-system categories include their descendants; system categories all/recent/uncategorized/favorites follow the app semantics.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'Maximum number of papers to return (default 10, max 200).',
          default: 10,
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'Offset for paging through matches (default 0). Response includes matchedTotal, hasMore, and nextOffset.',
          default: 0,
        },
        author: {
          type: 'string',
          description: 'Filter by author name (case-insensitive substring).',
        },
        yearFrom: {
          type: 'integer',
          description: 'Only papers published in this year or later.',
        },
        yearTo: {
          type: 'integer',
          description: 'Only papers published in this year or earlier.',
        },
        ragEnabled: {
          type: 'boolean',
          description: 'true only papers in the local RAG index; false only papers excluded from it.',
        },
        ragIndexStatus: {
          type: ['string', 'array'],
          items: {
            type: 'string',
            enum: ['none', 'lexical-only', 'pending', 'ready', 'stale', 'failed'],
          },
          description: "Filter by RAG index status (single value or array, including 'lexical-only').",
        },
        mineruStatus: {
          type: ['string', 'array'],
          items: {
            type: 'string',
            enum: ['parsed', 'missing', 'unknown'],
          },
          description: "Filter by MinerU parse status (single value or array: 'parsed', 'missing', or 'unknown').",
        },
        includeProcessingStatus: {
          type: 'boolean',
          default: false,
          description: 'Include ragIndexStatus, mineruStatus, and sourceStatus fields on each returned paper.',
        },
        sort: {
          type: 'string',
          enum: ['default', 'recent', 'year', 'title'],
          description: 'Sort order: default (library order), recent (import time), year (newest first), title (A-Z).',
        },
      },
    },
  },
  {
    name: 'get_paper_details',
    domain: 'papers',
    method: 'getPaperDetails',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Get complete bibliographic metadata, abstract, notes, citations, and attachments for a specific paper by its paperId. Includes ragEnabled (false means excluded from the local RAG index). attachments include id, kind, language (BCP 47 tag or null), storedPath, relativePath, fileName, fileSize, and missing. kind "translated-pdf" entries are translated PDFs attached for side-by-side reading (multiple languages/editions supported); kind "pdf" is the original file.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: {
          type: 'string',
          description: 'The unique ID of the paper in PaperQuay.',
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'get_paper_graph_neighbors',
    domain: 'graph',
    method: 'getPaperGraphNeighbors',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Inspect a paper\'s local knowledge-graph neighborhood (read-only): local library citations (both outgoing cites and incoming cited-by matched via inverted index), ABTT-centered semantic similarity neighbors (mutual-kNN), user custom relations, shared co-authors, and linked notes. Gracefully degrades with warnings if the RAG vector database or notes database is unavailable.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: {
          type: 'string',
          description: 'The unique ID of the paper in PaperQuay.',
        },
        includeCitations: {
          type: 'boolean',
          description: 'Include local library citations (cites & citedBy). Default true.',
          default: true,
        },
        includeSemantic: {
          type: 'boolean',
          description: 'Include ABTT mutual-kNN semantic neighbor papers from paperquay-rag.sqlite. Default true.',
          default: true,
        },
        includeCustomRelations: {
          type: 'boolean',
          description: 'Include manually authored custom relations touching this paper. Default true.',
          default: true,
        },
        includeCoAuthors: {
          type: 'boolean',
          description: 'Include local papers sharing normalized author names. Default true.',
          default: true,
        },
        includeNotes: {
          type: 'boolean',
          description: 'Include notes attached or linked to this paper. Default true.',
          default: true,
        },
        semanticNeighbors: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 8,
          description: 'Mutual-kNN k value (1-20, default 8).',
        },
        minCenteredCosine: {
          type: 'number',
          minimum: 0,
          maximum: 0.95,
          default: 0.15,
          description: 'Minimum ABTT-centered cosine threshold for semantic edges (default 0.15).',
        },
        bridge: {
          type: 'boolean',
          default: true,
          description: 'Include cross-component semantic bridge edges (isBridge). Default true.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 20,
          description: 'Maximum items returned per neighbor list (1-50, default 20).',
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'get_library_graph_summary',
    domain: 'graph',
    method: 'getLibraryGraphSummary',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Analyze the whole PaperQuay knowledge graph (read-only): Top-N local citation hubs (cited-by / citing), suspected author name variants (guarded against common-surname false merges), tag co-occurrence pairs, institution/research-group coverage and cross-institution co-authorships, isolated papers, custom relation breakdown, optional Louvain communities, and RAG-enabled semantic coverage.',
    inputSchema: {
      type: 'object',
      properties: {
        topN: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 15,
          description: 'Maximum items returned per ranked section (1-50, default 15).',
        },
        includeCitationHubs: {
          type: 'boolean',
          default: true,
          description: 'Include Top-N local citation hubs (topCited & topCiting). Default true.',
        },
        includeAuthorVariants: {
          type: 'boolean',
          default: true,
          description: 'Include suspected author name variant groups for human confirmation. Default true.',
        },
        includeTagCooccurrence: {
          type: 'boolean',
          default: true,
          description: 'Include Top-N co-occurring tag pairs across papers. Default true.',
        },
        includeInstitutions: {
          type: 'boolean',
          default: true,
          description: 'Include institution/research-group coverage, top institutions, and cross-institution co-authorships. Default true.',
        },
        includeCommunities: {
          type: 'boolean',
          default: false,
          description: 'Compute Louvain communities across citations, co-authors, and custom relations. Default false.',
        },
        includeIsolated: {
          type: 'boolean',
          default: true,
          description: 'Include isolated papers without local citation, co-author, or custom edges. Default true.',
        },
      },
    },
  },
  {
    name: 'list_graph_relations',
    domain: 'graph',
    method: 'listGraphRelations',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List manually authored custom knowledge-graph relations (read-only) with their id, source, target, label, description, weight, and updatedAt version token. Supports filtering by nodeId or label.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: {
          type: 'string',
          description: 'Optional node ID filter (paper:<id>, note:<id>, or bare paperId).',
        },
        label: {
          type: 'string',
          description: 'Optional case-insensitive label filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 50,
          description: 'Maximum relations returned per page (1-200, default 50).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Offset for pagination (default 0).',
        },
      },
    },
  },
  {
    name: 'manage_graph_relation',
    domain: 'graph',
    method: 'manageGraphRelation',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Create, batch-create (up to 100), update, or delete custom knowledge-graph relations between verified local paper or note nodes. Accepts paper:<id>, note:<id>, or bare paperId. Enforces write guards, node existence checks, optimistic locking (expectedUpdatedAt -> GRAPH_RELATION_CONFLICT), atomic JSON writes, and desktop graph hot-refresh.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'batch_create', 'update', 'delete'],
          description: 'Mutation action: create, batch_create, update, or delete.',
        },
        source: {
          type: 'string',
          description: 'For create: source node ID (paper:<id>, note:<id>, or bare paperId).',
        },
        target: {
          type: 'string',
          description: 'For create: target node ID (paper:<id>, note:<id>, or bare paperId).',
        },
        label: {
          type: 'string',
          description: 'For create/update: concise relation label (max 80 chars, e.g. 方法继承, 实验验证, 同课题组).',
        },
        description: {
          type: 'string',
          description: 'For create/update: optional evidence note or rationale (max 2000 chars).',
        },
        weight: {
          type: 'number',
          minimum: 0.1,
          maximum: 1,
          description: 'For create/update: optional edge weight between 0.1 and 1 (default 0.58).',
        },
        relations: {
          type: 'array',
          items: { type: 'object' },
          description: 'For batch_create: 1-100 objects with { source, target, label, description?, weight? }.',
        },
        relationId: {
          type: 'string',
          description: 'For update/delete: custom relation ID from list_graph_relations.',
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'For update/delete: updatedAt read from list_graph_relations. Required while PaperQuay is running.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['action'],
    },
  },
  {
    name: 'list_author_aliases',
    domain: 'graph',
    method: 'listAuthorAliases',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List persisted author alias merge rules (author_aliases) and optionally detect suspected author name variant clusters (including middle-name, initial, and East Asian hyphenated/concatenated variants with paper counts, affiliations, and ORCID) for human confirmation. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        includeVariantCandidates: {
          type: 'boolean',
          default: true,
          description: 'Include detected suspected author variant clusters alongside persisted alias rules. Default true.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 30,
          description: 'Maximum variant candidate clusters to return (1-100, default 30).',
        },
      },
    },
  },
  {
    name: 'manage_author_alias',
    conditional: true,
    domain: 'graph',
    method: 'manageAuthorAlias',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Create/update (upsert) or remove (delete) a persisted author alias merge rule in author_aliases so knowledge-graph co-author and institution perspectives unify confirmed author name variants. Guarded by ADR-0006 write protection (allowWhileAppRunning + expectedUpdatedAt optimistic locking when updating/deleting existing rules) and triggers desktop library/graph hot-refresh.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['upsert', 'delete'],
          description: 'Mutation action: upsert (confirm/update merge rule) or delete (remove alias rule).',
        },
        aliasKey: {
          type: 'string',
          description: 'Variant author name, normalized name key, or orcid:<id> to map or remove.',
        },
        canonicalKey: {
          type: 'string',
          description: 'For upsert: optional canonical identity key (defaults to orcid:<canonicalOrcid> or normalized canonicalName).',
        },
        canonicalName: {
          type: 'string',
          description: 'For upsert: preferred canonical author display name.',
        },
        canonicalOrcid: {
          type: 'string',
          description: 'For upsert: optional validated ORCID (0000-0000-0000-000X).',
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'updatedAt from list_author_aliases; required while PaperQuay is running when updating or deleting an existing alias rule.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['action', 'aliasKey'],
    },
  },
  {
    name: 'search_knowledge_base',
    domain: 'rag',
    method: 'searchKnowledgeBase',
    annotations: ANNOTATIONS_READ_EMBEDDING,
    description:
      'Hybrid semantic + full-text + exact short-term/equation search across the PaperQuay RAG knowledge base, with optional range filters (pageStart/pageEnd, sectionIds, sectionPathPrefix, nodeId) for targeted long-document retrieval and optional rerank: true support (using the desktop-configured Rerank endpoint or LLM listwise fallback, degrading cleanly when unavailable). Papers excluded from the local RAG index (ragEnabled: false) do not appear. When an embedding API is configured in PaperQuay reader settings, the query is vectorized and fused with FTS5 keyword and exact short-term/formula signals via reciprocal rank fusion (with per-paper diversity quota); otherwise it falls back to keyword-only search. Returns grounded text snippets with paper title, page number, block ID, sectionId/sectionPath/nodeId metadata, relevance score, locatorState, and the retrieval channels (vector/fts/exact/like) that matched each snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'The search query or concept to look up in the parsed paper text.',
        },
        paperId: {
          type: 'string',
          description: 'Optional paper ID to narrow down search to a single document.',
        },
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional 1-30 paper IDs to search together. Mutually exclusive with paperId; duplicates are removed while preserving order.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum number of evidence snippets to return (default 8, max 30).',
          default: 8,
        },
        mode: {
          type: 'string',
          enum: ['auto', 'hybrid', 'keyword'],
          description:
            "Retrieval mode. 'auto' (default) uses vector hybrid retrieval when an embedding API is configured, otherwise keyword-only. 'hybrid' requires vector retrieval and reports a warning when unavailable. 'keyword' forces FTS5 keyword-only search.",
          default: 'auto',
        },
        maxChunksPerPaper: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Optional per-paper diversity cap when searching across multiple papers.',
        },
        pageStart: {
          type: 'integer',
          minimum: 1,
          description: 'Optional inclusive 1-based start page filter (translated to 0-based page_index).',
        },
        pageEnd: {
          type: 'integer',
          minimum: 1,
          description: 'Optional inclusive 1-based end page filter (translated to 0-based page_index).',
        },
        sectionIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional section IDs to restrict retrieval to.',
        },
        sectionPathPrefix: {
          type: 'string',
          description: 'Optional section path prefix (e.g. "Chapter 3 > 3.2") to restrict retrieval to.',
        },
        nodeId: {
          type: 'string',
          description: 'Optional outline nodeId (from get_paper_outline) to restrict retrieval to that node and its descendant sections.',
        },
        rerank: SEARCH_KNOWLEDGE_BASE_RERANK_PARAM_SCHEMA,
      },
      required: ['query'],
    },
  },
  {
    name: 'read_paper_content',
    domain: 'rag',
    method: 'readPaperContent',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read structured content chunks from a paper in the knowledge base, optionally filtered by page index/range, block/chunk anchor neighborhood, or section/outline node (nodeId/sectionId). Papers excluded from the local RAG index never leak RAG chunks (falling back cleanly to MinerU file blocks by heading only when nodeId/sectionId is provided and cached MinerU headings exist).',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: {
          type: 'string',
          description: 'The unique ID of the paper.',
        },
        pageIndex: {
          type: 'integer',
          minimum: 0,
          description: '0-based page index to read chunks from a specific page.',
        },
        pageNumber: { type: 'integer', minimum: 1, description: '1-based page number, mutually exclusive with pageIndex and page ranges.' },
        pageStart: { type: 'integer', minimum: 1, description: 'Inclusive 1-based range start, defaults to pageEnd. Maximum span 20 pages.' },
        pageEnd: { type: 'integer', minimum: 1, description: 'Inclusive 1-based range end, defaults to pageStart.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Matched chunk offset for pagination.' },
        sourceType: {
          type: 'string',
          enum: ['auto', 'mineru-markdown', 'pdf-text', 'all'],
          default: 'auto',
          description: 'Auto prefers mineru-markdown on each page and falls back to pdf-text on pages without MinerU content.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum chunks to return (default 20, max 100).',
          default: 20,
        },
        blockId: { type: 'string', description: 'Return a chunk neighborhood around this MinerU block ID; mutually exclusive with page filters, chunkId, sectionId, and nodeId.' },
        chunkId: { type: 'string', description: 'Return a chunk neighborhood around this RAG chunk ID; mutually exclusive with page filters, blockId, sectionId, and nodeId.' },
        sectionId: { type: 'string', description: 'Read ordered chunks belonging to this section ID (or MinerU heading blockId); mutually exclusive with page filters, blockId, chunkId, and nodeId.' },
        nodeId: { type: 'string', description: 'Read ordered chunks belonging to this outline nodeId (from get_paper_outline) and its descendant sections; mutually exclusive with page filters, blockId, chunkId, and sectionId.' },
        around: { type: 'integer', minimum: 0, maximum: 10, default: 2, description: 'Number of same-source neighboring chunks on each side of the anchor (0-10).' },
        maxChars: { type: 'integer', minimum: 500, maximum: 80000, default: 24000, description: 'Character budget for returned chunk text (500-80000).' },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'search_notes',
    domain: 'notes',
    method: 'searchNotes',
    annotations: ANNOTATIONS_READ_EMBEDDING,
    description:
      'Search PaperQuay notes using batched vector KNN + FTS5 BM25 + RRF when the reader Embedding API is configured; otherwise use keyword retrieval. Supports filtering by paperId, linkedPaperId, pageKind, tag, type, and noteIds. Returns retrievalMode, channels, and degradation warning.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Natural-language question or keywords to search in note titles and editable contents.',
        },
        mode: {
          type: 'string', enum: ['auto', 'hybrid', 'keyword'], default: 'auto',
          description: 'Retrieval mode; keyword never calls the Embedding API.',
        },
        pageKind: {
          type: 'string',
          enum: ['', 'paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'],
          description: 'Filter notes by page kind in both retrieval channels; an empty string clears the filter.',
        },
        paperId: {
          type: 'string',
          description: 'Filter notes linked to a specific paper ID.',
        },
        linkedPaperId: {
          type: 'string',
          description: 'Filter notes whose linkedPaperId equals this paper ID (reference chip).',
        },
        tag: {
          type: 'string',
          description: 'Filter notes carrying this tag (leading # is stripped, case-insensitive).',
        },
        type: {
          type: 'string',
          enum: ['standalone', 'highlight', 'area', 'ai-chat'],
          description: 'Filter notes by note type.',
        },
        noteIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Restrict results to these note IDs.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum notes to return (default 10).',
          default: 10,
        },
      },
    },
  },
  {
    name: 'get_note',
    domain: 'notes',
    method: 'getNote',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read a note and its source metadata. Returns the structured Tiptap contentJson (contentFormat "tiptap-json") for lossless update_note round trips, plus paginated contentText; use nextOffset until null. Very large documents omit contentJson and set contentJsonTruncated.',
    inputSchema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'Note ID returned by search_notes.' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 20000, default: 12000 },
      },
      required: ['noteId'],
    },
  },
  {
    name: 'create_note',
    domain: 'notes',
    method: 'createNote',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Create a new PaperQuay note. Tags and [[wiki-links]] inside the content are extracted automatically, the full-text index is updated, and the note is linked to a paper when paperId is given (otherwise it becomes a global note). Supports optional verified source anchors[] (up to 50; MinerU blockId is validated against parsed blocks/chunks and fake blockIds are rejected with INVALID_ANCHOR_BLOCK; non-MinerU papers support pageNumber/pageIndex + excerpt fallback) and fromQaSessionId (+ optional qaMessageIds) to distill a sidebar QA session with aiChatId provenance and clickable noteAnchorBlock cards. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Note title. Empty when omitted; a content-only note is allowed.',
        },
        content: {
          type: 'string',
          description: 'Note body as Markdown/plain text. #tags, [[note titles]], and [label](paperquay://anchor/<id>) links inside are parsed into structured Tiptap nodes.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit tags (leading # is stripped). Merged with #tags found in the content.',
        },
        paperId: {
          type: 'string',
          description: 'Paper ID to attach the note to. Omit for a global note (or auto-inherited from fromQaSessionId when available).',
        },
        type: {
          type: 'string',
          enum: ['standalone', 'highlight', 'area', 'ai-chat'],
          description: 'Note type; defaults to standalone.',
        },
        pageKind: {
          type: 'string',
          enum: ['paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'],
          description: 'Structural page kind (defaults to qa when fromQaSessionId is given and pageKind is omitted).',
        },
        folderId: {
          type: 'string',
          description: 'Note folder ID (see list_note_folders). Omit for uncategorized.',
        },
        anchors: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional verified source anchors (max 50): { id?, paperId?, blockId?, pageNumber?, pageIndex?, excerpt?, label? }. MinerU blockIds are validated (invalid blockId -> INVALID_ANCHOR_BLOCK); non-MinerU anchors require pageNumber >= 1 (or pageIndex >= 0) and non-empty excerpt.',
        },
        fromQaSessionId: {
          type: 'string',
          description: 'Optional QA session ID (from list_qa_sessions) to record aiChatId/aiChatMessageIds provenance and auto-import located citations as noteAnchorBlock cards when anchors is omitted.',
        },
        qaMessageIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of message IDs within fromQaSessionId to link and extract citations from.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
    },
  },
  {
    name: 'update_note',
    domain: 'notes',
    method: 'updateNote',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Update an existing note by noteId. Only the provided fields change: title, content (Markdown/plain text; the shared Markdown parser rebuilds the stored rich-text JSON and clears the HTML cache), contentJson (structured Tiptap doc; written as-is and takes precedence over content — do not pass both), tags (full replacement, leading # stripped), pageKind (pass an empty string to clear it), folderId (pass an empty string to move the note to uncategorized), and/or paperId (move the note to another paper; unknown papers return PAPER_NOT_FOUND). If the note already has anchors, a content/contentJson update MUST keep every paperquay://anchor/<id> link or noteAnchorBlock; otherwise the write is rejected with NOTE_ANCHOR_MISSING and only metadata fields may change. Pass expectedUpdatedAt from get_note while PaperQuay is running; a mismatch returns NOTE_CONFLICT. At least one field is required.',
    inputSchema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The unique ID of the note (see search_notes).' },
        title: { type: 'string' },
        content: { type: 'string', description: 'New note body as Markdown/plain text; rebuilt into rich-text JSON at write time.' },
        contentJson: {
          type: 'object',
          description: 'Structured Tiptap doc ({type:"doc", content:[...]}) copied from get_note.contentJson. Preserves formatting and anchors exactly; do not combine with content.',
        },
        tags: { type: 'array', items: { type: 'string' }, description: 'Full tag list, replacing the existing one.' },
        pageKind: {
          type: 'string',
          enum: ['', 'paper-card', 'concept', 'synthesis', 'qa', 'excerpt', 'index', 'log', 'overview'],
          description: 'Structural page kind; pass an empty string to clear it.',
        },
        folderId: { type: 'string', description: 'Move the note into this folder (see list_note_folders); empty string moves it to uncategorized.' },
        paperId: { type: 'string', description: 'Move the note to this paper ID; empty string makes it a global note. Unknown papers return PAPER_NOT_FOUND.' },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Note updatedAt from get_note. Required while PaperQuay is running; a mismatch returns NOTE_CONFLICT with the current updatedAt.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['noteId'],
    },
  },
  {
    name: 'delete_note',
    domain: 'notes',
    method: 'deleteNote',
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description:
      'Soft-delete a note by noteId (the note is marked deleted and removed from the full-text index). Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.',
    inputSchema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', description: 'The unique ID of the note (see search_notes).' },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Note updatedAt from get_note. Required while PaperQuay is running.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['noteId'],
    },
  },
  {
    name: 'list_note_tags',
    domain: 'notes',
    method: 'listNoteTags',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List all note tags with usage counts, optionally filtered to notes of one paper. Read-only. Use it to discover existing tags before create_note/update_note.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: {
          type: 'string',
          description: 'Optional paper ID to only count tags on that paper\'s notes.',
        },
      },
    },
  },
  {
    name: 'list_note_folders',
    domain: 'notes',
    method: 'listNoteFolders',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List the note folder tree (id, name, parentId, sortOrder, updatedAt). Read-only. Use it to discover folderId values and version snapshots before create_note/update_note/create_note_folder/rename_note_folder/delete_note_folder.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_note_folder',
    domain: 'notes',
    method: 'createNoteFolder',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Create a note folder, optionally nested under parentId. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Folder name.' },
        parentId: { type: 'string', description: 'Optional parent folder ID (see list_note_folders).' },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['name'],
    },
  },
  {
    name: 'rename_note_folder',
    domain: 'notes',
    method: 'renameNoteFolder',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Rename a note folder by folderId. Pass expectedUpdatedAt from list_note_folders; required while PaperQuay is running and a mismatch returns NOTE_CONFLICT.',
    inputSchema: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'The unique ID of the folder (see list_note_folders).' },
        name: { type: 'string', description: 'New folder name.' },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Folder updatedAt from list_note_folders. Required while PaperQuay is running.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['folderId', 'name'],
    },
  },
  {
    name: 'delete_note_folder',
    domain: 'notes',
    method: 'deleteNoteFolder',
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description:
      'Delete a note folder and all its subfolders; notes inside are moved to uncategorized (not deleted). Returns deleted folder IDs, affected note IDs and their new updatedAt. While PaperQuay is running, pass expectedUpdatedAt and expectedFolderVersions; any changed version rejects the whole delete.',
    inputSchema: {
      type: 'object',
      properties: {
        folderId: { type: 'string', description: 'The unique ID of the folder (see list_note_folders).' },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Target folder updatedAt from list_note_folders. Required while PaperQuay is running.',
        },
        expectedFolderVersions: {
          type: 'object',
          description: 'Version snapshot { folderId: updatedAt } covering the target folder and every descendant. Any changed version rejects the whole delete.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['folderId'],
    },
  },
  {
    name: 'zotero_list_collections',
    domain: 'zotero',
    method: 'zoteroListCollections',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List collections/folders from the local Zotero library, including item counts and hierarchical keys.',
    inputSchema: {
      type: 'object',
      properties: {
        dataDir: {
          type: 'string',
          description: 'Optional custom Zotero data directory. Omit to auto-detect.',
        },
      },
    },
  },
  {
    name: 'zotero_search_items',
    domain: 'zotero',
    method: 'zoteroSearchItems',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Search items in the local Zotero library by title, author, year, DOI, or within a specific collection.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords to search in title, creators, year, or DOI.',
        },
        collectionKey: {
          type: 'string',
          description: 'Optional Zotero collection key to narrow down search to a specific collection.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum items to return (default 50, max 200).',
          default: 50,
        },
        dataDir: {
          type: 'string',
          description: 'Optional custom Zotero data directory. Omit to auto-detect.',
        },
      },
    },
  },
  {
    name: 'zotero_preview_sync',
    domain: 'zotero',
    method: 'zoteroPreviewSync',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Preview diff before syncing items or a collection from Zotero to PaperQuay. Checks which items are ready, already exist, or lack local PDFs.',
    inputSchema: {
      type: 'object',
      properties: {
        itemKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific Zotero item keys to check for syncing.',
        },
        collectionKey: {
          type: 'string',
          description: 'Zotero collection key to check for syncing.',
        },
        dataDir: {
          type: 'string',
          description: 'Optional custom Zotero data directory. Omit to auto-detect.',
        },
      },
    },
  },
  {
    name: 'paperquay_sync_from_zotero',
    conditional: true,
    domain: 'zotero',
    method: 'paperquaySyncFromZotero',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Import selected items or a collection from the local Zotero library into PaperQuay, copying local PDFs and preserving metadata and collections. Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is explicitly set.',
    inputSchema: {
      type: 'object',
      properties: {
        itemKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'Specific Zotero item keys to import into PaperQuay.',
        },
        collectionKey: {
          type: 'string',
          description: 'Zotero collection key to import into PaperQuay.',
        },
        targetCategoryId: {
          type: 'string',
          description: 'Optional target PaperQuay category ID to assign imported papers to.',
        },
        createCollectionCategory: {
          type: 'boolean',
          description: 'Whether to create/use a category matching the Zotero collection name when targetCategoryId is omitted (default true).',
          default: true,
        },
        ragEnabled: {
          type: 'boolean',
          description: 'Optional override for initial RAG membership of newly imported papers; when omitted, respects target category defaultRagEnabled.',
        },
        dataDir: {
          type: 'string',
          description: 'Optional custom Zotero data directory. Omit to auto-detect.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
    },
  },
  {
    name: 'import_pdfs',
    conditional: true,
    domain: 'papersWrite',
    method: 'importPdfs',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Import local PDF files into the PaperQuay library. Copies each file into the library storage directory (per importMode), deduplicates by content hash and by metadata DOI/title when provided, and optionally assigns papers to a category (existing targetCategoryId, or categoryName which is created when missing). Refused while the PaperQuay desktop app is running unless allowWhileAppRunning is true. Does not fetch Crossref references (unlike the desktop import).',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Absolute paths of the local PDF files to import.',
        },
        metadata: {
          type: 'object',
          description:
            'Optional per-file metadata overrides, keyed by the exact source path. Supported keys: title, titleZh, authors (string[]), authorDetails (object[]), year, publication, doi, url, abstractText, itemType, publisher, institution, reportNumber, volume, issue, pages, isbn, issn, language (BCP 47), citationKey, keywords (string[]), tags (string[]). authorDetails takes precedence over authors.',
          additionalProperties: { type: 'object' },
        },
        targetCategoryId: {
          type: 'string',
          description: 'Existing non-system category ID to assign all imported papers to (mutually exclusive with categoryName). Use list_categories to discover IDs.',
        },
        categoryName: {
          type: 'string',
          description: 'Root category name to assign imported papers to; created when no non-system root category with that name (case-insensitive) exists.',
        },
        importMode: {
          type: 'string',
          enum: ['copy', 'move', 'keep'],
          description: "File handling mode; defaults to the library's importMode setting ('copy'). 'copy' copies into the storage dir, 'move' moves the original file, 'keep' references the original path without copying.",
        },
        ragEnabled: {
          type: 'boolean',
          description: 'Optional override for initial RAG membership of newly imported papers; when omitted, respects target category defaultRagEnabled.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paths'],
    },
  },
  {
    name: 'read_paper_figure',
    domain: 'mineru',
    method: 'readPaperFigure',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read one MinerU figure or table block by paperId + blockId (blockId like page-3-block-2 from read_paper_content / search_knowledge_base; pageIndex is a fallback). Returns caption, page, blockId, block type and, for image blocks within the size limit, one MCP image content block with base64 data. Tables return structured table text; oversized or missing images return metadata plus a limitation note.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        blockId: { type: 'string', description: 'MinerU block ID, e.g. page-3-block-2.' },
        pageNumber: { type: 'integer', minimum: 1, description: '1-based alias for pageIndex. Both must identify the same page when supplied together.' },
        pageIndex: {
          type: 'integer',
          minimum: 0,
          description: '0-based page fallback: return the first figure/table on this page when blockId is omitted.',
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'list_paper_figures_and_tables',
    domain: 'mineru',
    method: 'listPaperFiguresAndTables',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List normalized MinerU image, chart, table, and equation blocks for one paper after PDF.js repair patches and parse edits are applied. image includes ordinary image blocks; chart is a separate kind and is included only when requested explicitly.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['image', 'table', 'equation', 'chart'] },
          description: 'Kinds to include. Omit for image, table, equation, and chart; kinds:["image"] excludes chart blocks.',
        },
        pageStart: { type: 'integer', minimum: 1, description: 'Inclusive 1-based page filter.' },
        pageEnd: { type: 'integer', minimum: 1, description: 'Inclusive 1-based page filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'Maximum returned items.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Result offset.' },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'get_library_overview',
    domain: 'papers',
    method: 'getLibraryOverview',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Summarize the whole PaperQuay library in one call: paper counts, favorites, uncategorized records, attachments, top categories, recent imports, RAG index health, and note counts. Use it before broad searches to see what exists.',
    inputSchema: {
      type: 'object',
      properties: {
        includeTags: {
          type: 'boolean',
          description: 'Include the top 20 tags by usage.',
          default: false,
        },
        recentLimit: {
          type: 'integer',
          description: 'Number of recently imported papers to return (default 5, max 20).',
          default: 5,
        },
        topCategories: {
          type: 'integer',
          description: 'Number of categories to return, ordered by paper count (default 10, max 50).',
          default: 10,
        },
      },
    },
  },
  {
    name: 'get_paper_brief',
    domain: 'papers',
    method: 'getPaperBrief',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'One-call deep-reading context for one paper: metadata, attachments and translated PDF state, RAG index state, outline (first 30 sections), recent annotations, note counts, and references. Use it instead of separate get_paper_details / get_paper_outline / list_annotations calls before reading or writing.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        outlineLimit: { type: 'integer', minimum: 1, maximum: 200, default: 30, description: 'Maximum outline sections to include.' },
        outlineMaxDepth: { type: 'integer', minimum: 1, maximum: 6, default: 2, description: 'Maximum outline heading depth.' },
        includeAiSummary: { type: 'boolean', default: true, description: 'Include the AI-derived navigation summary.' },
        includeOutline: {
          type: 'boolean',
          description: 'Include the section outline (MinerU headings, RAG section paths as fallback).',
          default: true,
        },
        includeAnnotations: {
          type: 'boolean',
          description: 'Include recent PDF highlights and area annotations.',
          default: true,
        },
        annotationLimit: {
          type: 'integer',
          description: 'Maximum annotations to include (default 5, max 20).',
          default: 5,
        },
        referenceLimit: {
          type: 'integer',
          description: 'Maximum references to include (default 10, max 50).',
          default: 10,
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'get_papers_brief',
    domain: 'paperBriefs',
    method: 'getPapersBrief',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Get lightweight deep-reading briefs for 1-20 papers in one call, preserving input order and returning missingPaperIds. Includes metadata, attachment/index state, a bounded outline, note/annotation counts, and reference counts.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: { type: 'array', items: { type: 'string' }, description: '1-20 paper IDs; duplicates are removed while preserving order.' },
        includeOutline: { type: 'boolean', default: true },
        outlineLimit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
        outlineMaxDepth: { type: 'integer', minimum: 1, maximum: 6, default: 2 },
        includeAiSummary: { type: 'boolean', default: false },
        includeAnnotations: { type: 'boolean', default: false },
        annotationLimit: { type: 'integer', minimum: 0, maximum: 20, default: 5 },
        referenceLimit: { type: 'integer', minimum: 0, maximum: 50, default: 5 },
      },
      required: ['paperIds'],
    },
  },
  {
    name: 'list_qa_sessions',
    domain: 'qaSessions',
    method: 'listQaSessions',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read-only list of saved PaperQuay QA sessions with distillation tracking (distilledNoteIds and paperHasCardNote). Supports filtering by minMessageCount and undistilledOnly to locate high-value sessions ready for note distillation. Gracefully returns an empty page when optional QA tables do not exist.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'Match a paper workspace_id or a selected scope paper ID.' },
        scopeType: { type: 'string', enum: ['all', 'paper', 'global'], default: 'all' },
        query: { type: 'string', description: 'Case-insensitive substring filter over session titles and message content.' },
        minMessageCount: { type: 'integer', minimum: 0, default: 0, description: 'Only return sessions with at least this many messages (default 0).' },
        undistilledOnly: { type: 'boolean', default: false, description: 'When true, return only sessions not yet linked to any active note via ai_chat_id (default false).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
  {
    name: 'get_qa_session',
    domain: 'qaSessions',
    method: 'getQaSession',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read one saved QA session with messages ordered by seq, parsed citations/retrievalTrace/qaContext/attachments metadata, and a bounded character budget.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        includeRetrievalTrace: { type: 'boolean', default: true },
        includeThinking: { type: 'boolean', default: false },
        maxChars: { type: 'integer', minimum: 1000, maximum: 120000, default: 40000 },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'get_document_overview',
    domain: 'paperBriefs',
    method: 'getDocumentOverview',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read persisted long-document overview and chapter/section summary cards from rag_documents and rag_nodes (read-only, zero LLM calls). Respects ADR-0003 ragEnabled=false exclusion (withholding RAG summaries with ragPaused: true), degrades cleanly on legacy pre-v0.11 databases without rag_documents/rag_nodes (overviewStatus: "none"), and returns deterministic locatorState.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: {
          type: 'string',
          description: 'The paper ID in PaperQuay.',
        },
        includeNodeSummaries: {
          type: 'boolean',
          default: true,
          description: 'Include persisted per-chapter/section summary text and previews on returned nodes (default true).',
        },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: 2,
          description: 'Maximum outline node depth to return (1-4, default 2).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Offset for paginating returned outline nodes (default 0).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 50,
          description: 'Maximum outline nodes to return per page (1-100, default 50).',
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'get_paper_outline',
    domain: 'mineru',
    method: 'getPaperOutline',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read a paginated, filterable hierarchical paper outline with nodeId, parentNodeId, depth, role, page ranges, chunk/token estimates, summary previews, and document structure metadata (structureSource, isLongDocument, outlinePreferred, pageCount, docType). Prefers persisted rag_nodes (+ rag_documents) when available and not RAG-excluded; falls back cleanly to MinerU heading blocks (with PDF.js repair patches and parse-edits) and legacy rag_chunks section_path aggregation. Use it to drill down into chapters before calling read_paper_content(nodeId) or search_knowledge_base(nodeId/pageStart/pageEnd).',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        maxDepth: {
          type: 'integer',
          minimum: 1,
          maximum: 6,
          description: 'Maximum heading depth to return (1-6; defaults to 2 for long documents in rag_nodes when omitted, otherwise 3).',
        },
        parentNodeId: {
          type: 'string',
          description: 'Optional parent nodeId to list direct child sections under that outline node.',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Offset for paginating outline nodes/sections (default 0).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          default: 80,
          description: 'Maximum outline nodes/sections to return per page (1-200, default 80).',
        },
        query: {
          type: 'string',
          description: 'Optional keyword query matching outline node titles, section paths, or persisted summaries.',
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'list_paper_references',
    domain: 'graph',
    method: 'listPaperReferences',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List the references of one paper from PaperQuay paper_references, ordered by sequence, and mark which entries already exist in the local library by DOI or title. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        limit: {
          type: 'integer',
          description: 'Maximum references to return (default 50, max 200).',
          default: 50,
        },
        offset: {
          type: 'integer',
          description: 'Offset for paging through long reference lists.',
          default: 0,
        },
        resolveInLibrary: {
          type: 'boolean',
          description: 'Match each reference against the local library by DOI or title and return inLibrary/paperId.',
          default: true,
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'export_citations',
    domain: 'papers',
    method: 'exportCitations',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Export citations for up to 50 papers as BibTeX, RIS, CSL-JSON, GB/T 7714, APA 7, IEEE, or LaTeX \\cite{}. Powered by the unified citation engine shared with Desktop for byte-identical output. Read-only; returns the formatted text plus missing paper IDs.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paper IDs to export (1-50).',
        },
        format: {
          type: 'string',
          enum: ['bibtex', 'ris', 'csl-json', 'gbt7714', 'apa7', 'ieee', 'latex-cite'],
          description: 'Output format (default bibtex).',
          default: 'bibtex',
        },
        includeAbstract: {
          type: 'boolean',
          description: 'Include abstracts in BibTeX, RIS, or CSL-JSON output.',
          default: true,
        },
      },
      required: ['paperIds'],
    },
  },
  {
    name: 'list_annotations',
    domain: 'papers',
    method: 'listAnnotations',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List PDF highlights and area annotations of one paper, ordered by page, with excerpt, comment, color, bbox, page number and note ID. Read-only; use it when the answer depends on what the user marked while reading.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The paper ID in PaperQuay.' },
        type: {
          type: 'string',
          enum: ['all', 'highlight', 'area'],
          description: 'Annotation type filter (default all).',
          default: 'all',
        },
        pageNumber: {
          type: 'integer',
          description: 'Optional 1-based PDF page number.',
        },
        limit: {
          type: 'integer',
          description: 'Maximum annotations to return (default 50, max 100).',
          default: 50,
        },
        offset: {
          type: 'integer',
          description: 'Offset for paging through annotations.',
          default: 0,
        },
      },
      required: ['paperId'],
    },
  },
  {
    name: 'list_categories',
    domain: 'papers',
    method: 'listCategories',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'List all PaperQuay library categories (system and user) with parent/child structure and paper counts. Read-only. Use it to discover categoryId values for import_pdfs, manage_category, set_paper_categories, and the search_papers categoryId filter.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'manage_category',
    domain: 'papersWrite',
    method: 'manageCategory',
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description:
      'Create, rename, move, update (e.g. defaultRagEnabled policy), or delete a PaperQuay library category. delete cascades to all descendant categories, unlinks papers (never deletes papers), and returns affected category/paper counts. System categories (all/recent/uncategorized/favorites) cannot be modified, moved, deleted, or used as a parent. rename/move/update/delete require expectedUpdatedAt while the app is running; cascading delete also accepts expectedCategoryVersions for every affected descendant.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'rename', 'move', 'update', 'delete'],
          description: 'The operation to perform.',
        },
        categoryId: {
          type: 'string',
          description: 'Target category ID (required for rename/move/update/delete).',
        },
        name: {
          type: 'string',
          description: 'Category name (required for create/rename; optional for update).',
        },
        parentId: {
          type: 'string',
          description: 'Parent category ID for create/move; omit or empty for root level. Moving a category under itself or its own descendant is rejected.',
        },
        sortOrder: {
          type: 'integer',
          description: 'Optional explicit sort order applied by move or update.',
        },
        defaultRagEnabled: {
          type: 'boolean',
          description: 'Default initial RAG membership for papers newly imported into this category (default true; child categories inherit parent on create when omitted). Does not retroactively change existing papers.',
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Target category updatedAt from list_categories. Required for rename/move/delete while PaperQuay is running.',
        },
        expectedCategoryVersions: {
          type: 'object',
          description: 'Version snapshot { categoryId: updatedAt } for every affected descendant on a cascading delete. Any changed version rejects the whole delete.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['action'],
    },
  },
  {
    name: 'set_paper_categories',
    domain: 'papersWrite',
    method: 'setPaperCategories',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Assign or remove non-system categories on one or more papers. Use replace to set the exact category list, or add/remove to adjust it (replace cannot be combined with add/remove). Every paper is version-checked; any stale expectedUpdatedAt rejects the whole batch (all-or-nothing). System categories are computed by the app and cannot be assigned; use update_paper isFavorite for favorites.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paper IDs to update. Every ID must exist, otherwise nothing is changed.',
        },
        add: {
          type: 'array',
          items: { type: 'string' },
          description: 'Category IDs to add to each paper.',
        },
        remove: {
          type: 'array',
          items: { type: 'string' },
          description: 'Category IDs to remove from each paper.',
        },
        replace: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact category list to set on each paper (mutually exclusive with add/remove).',
        },
        expectedUpdatedAt: EXPECTED_UPDATED_AT_SCHEMA,
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperIds'],
    },
  },
  {
    name: 'set_papers_rag_enabled',
    domain: 'papersWrite',
    method: 'setPapersRagEnabled',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Batch toggle local RAG knowledge-base membership for 1-200 papers in one atomic transaction. Strictly preserves existing RAG indexes, PDFs, MinerU cache, and notes (setting ragEnabled=false pauses participation and excludes the papers from RAG search and semantic similarity; setting ragEnabled=true immediately restores preserved indexes). Any stale expectedUpdatedAt rejects the whole batch with PAPER_CONFLICT.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: '1-200 paper IDs to update. Every ID must exist, otherwise nothing is changed.',
        },
        ragEnabled: {
          type: 'boolean',
          description: 'true to include in the local RAG knowledge base; false to pause/exclude while preserving existing indexes.',
        },
        expectedUpdatedAt: EXPECTED_UPDATED_AT_SCHEMA,
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperIds', 'ragEnabled'],
    },
  },
  {
    name: 'update_paper',
    domain: 'papersWrite',
    method: 'updatePaper',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Update bibliographic metadata, incremental tags (addTags/removeTags), or RAG membership of an existing paper. Only whitelisted fields are accepted: title, titleZh, authors (string[]), authorDetails (object[]), year, publication, doi, url, abstractText, itemType, publisher, institution, reportNumber, volume, issue, pages, isbn, issn, language (BCP 47), citationKey, tier (T1|T2|T3|ref|archive|null), keywords (string[]), tags (string[]), addTags (string[]), removeTags (string[]), userNote, aiSummary, citation, isFavorite, ragEnabled (boolean). tags cannot be combined with addTags/removeTags. authorDetails takes precedence over authors when both are provided. Setting ragEnabled=false excludes the paper from RAG search and semantic similarity while preserving its existing RAG index (as well as PDFs, MinerU cache, and notes); setting ragEnabled=true re-enables membership and immediately restores any preserved index without rebuilding. Unknown fields are rejected. Pass expectedUpdatedAt for checked parallel writes; stale versions return PAPER_CONFLICT.',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', description: 'The unique ID of the paper in PaperQuay.' },
        title: { type: 'string' },
        titleZh: { type: 'string', description: 'Chinese title.' },
        authors: { type: 'array', items: { type: 'string' }, description: 'Full author list, replacing the existing one.' },
        authorDetails: {
          type: 'array',
          description: 'Detailed authors, replacing the existing list; takes precedence over authors. Each item accepts name, givenName, familyName, affiliation, and ORCID.',
          items: { type: 'object' },
        },
        year: { type: ['string', 'integer', 'null'], description: 'Publication year.' },
        publication: { type: 'string' },
        doi: { type: 'string' },
        url: { type: 'string' },
        abstractText: { type: 'string' },
        itemType: { type: 'string', description: 'e.g. journalArticle, conferencePaper, book, thesis, report.' },
        publisher: { type: 'string' },
        institution: { type: 'string' },
        reportNumber: { type: 'string' },
        volume: { type: 'string' },
        issue: { type: 'string' },
        pages: { type: 'string' },
        isbn: { type: 'string' },
        issn: { type: 'string' },
        language: { type: 'string', description: 'Paper language as a BCP 47 tag, for example en or zh-Hans.' },
        citationKey: { type: 'string', description: 'Optional citation key matching ^[A-Za-z0-9_:\\-.]+$. Empty clears it; duplicate keys are allowed.' },
        tier: {
          type: ['string', 'null'],
          enum: ['T1', 'T2', 'T3', 'ref', 'archive', '', null],
          description: 'First-class quality/role tier (T1, T2, T3, ref, archive). Empty string or null clears it.',
        },
        keywords: { type: 'array', items: { type: 'string' }, description: 'Full keyword list, replacing the existing one.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Full tag list, replacing the existing one (mutually exclusive with addTags/removeTags).' },
        addTags: { type: 'array', items: { type: 'string' }, description: 'Tags to add incrementally (case-insensitive deduplication; preserves existing tag casing).' },
        removeTags: { type: 'array', items: { type: 'string' }, description: 'Tags to remove incrementally (case-insensitive match).' },
        userNote: { type: 'string' },
        aiSummary: { type: 'string' },
        citation: { type: 'string' },
        isFavorite: { type: 'boolean' },
        ragEnabled: {
          type: 'boolean',
          description: 'Whether the paper participates in the RAG knowledge base. Setting false excludes the paper from RAG search and semantic similarity while preserving its existing RAG index (as well as PDFs, MinerU cache, and notes); setting true re-enables membership and immediately restores any preserved index without rebuilding.',
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Paper updatedAt from get_paper_details. Required while PaperQuay is running; a mismatch returns PAPER_CONFLICT with the current updatedAt.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperId'],
    },
  },
  {
    name: 'batch_update_papers',
    domain: 'papersWrite',
    method: 'batchUpdatePapers',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Atomically update metadata, incremental tags (addTags/removeTags), and lossless ragEnabled flags for 1-200 papers in a single SQLite transaction. Each item targets a unique paperId and may provide addTags, removeTags, and/or patch (using the same whitelisted fields as update_paper). patch.tags is mutually exclusive with addTags/removeTags. Any validation error, unknown paperId, or stale expectedUpdatedAt rolls back the entire batch.',
    inputSchema: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '1-200 update entries, each with unique paperId, optional expectedUpdatedAt, addTags, removeTags, and/or patch.',
          items: {
            type: 'object',
          },
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['items'],
    },
  },
  {
    name: 'preview_delete_papers',
    domain: 'papersWrite',
    method: 'previewDeletePapers',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read-only delete preview. Lists each target paper with updatedAt, every attachment and its status, files that will be deleted, shared files referenced by other papers/attachments, and files outside the managed library paths. Pass the returned previewVersion to delete_papers. Always preview and confirm with the user before deleting.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paper IDs to preview.',
        },
        deleteFiles: {
          type: 'boolean',
          description: 'Preview removing every attachment file of the selected papers (default false).',
          default: false,
        },
        deleteFilePaperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paper IDs whose attachment files should be removed (must be a subset of paperIds).',
        },
      },
      required: ['paperIds'],
    },
  },
  {
    name: 'delete_papers',
    domain: 'papersWrite',
    method: 'deletePapers',
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description:
      'Delete one or more papers from the PaperQuay library. By default only database records are removed; deleteFiles: true removes every managed attachment file, deleteFilePaperIds removes files only for the listed papers. Only managed files not shared with another record are deleted; shared/unmanaged files are kept and reported. The database commits before files are touched, and file failures return partialFailure with fileErrors. While PaperQuay is running you must pass the previewVersion from preview_delete_papers; a stale preview rejects the whole delete.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Paper IDs to delete. Every ID must exist, otherwise nothing is changed.',
        },
        deleteFiles: {
          type: 'boolean',
          description: 'Also delete managed attachment files from the library storage directory (default false).',
          default: false,
        },
        deleteFilePaperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only delete files for these paper IDs (must be a subset of paperIds).',
        },
        previewVersion: {
          type: 'string',
          description: 'previewVersion returned by preview_delete_papers. Required while PaperQuay is running; a mismatch returns PAPER_CONFLICT and requires a new preview.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperIds'],
    },
  },
  {
    name: 'attach_translated_pdf',
    conditional: true,
    domain: 'translatedPdfs',
    method: 'attachTranslatedPdf',
    annotations: ANNOTATIONS_WRITE_CREATE,
    description:
      'Call preview_attachment_change with action attach-translation, then submit the same options with previewVersion, expectedUpdatedAt and requestId. Calls without previewVersion return PREVIEW_REQUIRED with the preview parameters to use.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        previewVersion: pdfAttachments.confirmation.previewVersion,
        requestId: pdfAttachments.confirmation.requestId,
        rebuild: { type: 'boolean' },
        importMode: { type: 'string', enum: ['copy', 'keep'] },
        paperId: { type: 'string', description: 'The unique ID of the paper in PaperQuay.' },
        sourcePath: { type: 'string', description: 'Absolute path of the translated PDF to attach.' },
        language: {
          type: ['string', 'null'],
          description: 'BCP 47 language tag. Defaults to zh-CN when omitted; pass null for an unspecified language.',
        },
        variant: {
          type: 'string',
          enum: ['default', 'standard', 'sbs'],
          description: "Optional translated PDF edition variant ('standard' or legacy 'default' for standard translated PDF, 'sbs' for bilingual side-by-side PDF).",
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Paper updatedAt from get_paper_details. Required while PaperQuay is running.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperId', 'sourcePath'],
    },
  },
  {
    name: 'remove_translated_pdf',
    domain: 'translatedPdfs',
    method: 'removeTranslatedPdf',
    annotations: ANNOTATIONS_WRITE_DESTRUCTIVE,
    description:
      'Call preview_attachment_change with action remove and a specific translated attachmentId, then submit the same fields with previewVersion, expectedUpdatedAt and requestId. deleteFile defaults to false. Calls without previewVersion return PREVIEW_REQUIRED.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        previewVersion: pdfAttachments.confirmation.previewVersion,
        requestId: pdfAttachments.confirmation.requestId,
        rebuild: { type: 'boolean' },
        paperId: { type: 'string', description: 'The unique ID of the paper in PaperQuay.' },
        attachmentId: {
          type: 'string',
          description: 'Optional translated-pdf attachment ID from get_paper_details. Defaults to the latest translated-pdf attachment.',
        },
        deleteFile: {
          type: 'boolean',
          description: 'Delete only a managed, exclusive file when that exact attachment is bound by the preview.',
          default: false,
        },
        expectedUpdatedAt: {
          type: 'number',
          description: 'Paper updatedAt from get_paper_details. Required while PaperQuay is running.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
      required: ['paperId'],
    },
  },
  ...pdfAttachments.definitions({
    read: ANNOTATIONS_READ_LOCAL,
    write: ANNOTATIONS_WRITE_UPDATE,
    destructive: ANNOTATIONS_WRITE_DESTRUCTIVE,
    allow: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  }),
  {
    name: 'preview_pdf_filename_normalization',
    domain: 'pdfNaming',
    method: 'previewPdfFilenameNormalization',
    annotations: ANNOTATIONS_READ_LOCAL,
    description:
      'Read-only preview of PDF filename normalization for original and translated PDFs using the library naming/regex config (or an optional overrideConfig). Classifies each attachment (rename, unchanged, skipped-external, skipped-missing, skipped-shared, etc.) and returns planHash required by normalize_pdf_filenames.',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of paper IDs to scope the preview (omit to preview the entire library).',
        },
        attachmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of attachment IDs to scope the preview.',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['original', 'translated'] },
          description: 'Optional attachment role filter (original and/or translated).',
        },
        overrideConfig: {
          type: 'object',
          description: 'Optional temporary PdfNamingConfig override (templates, separator, regexRules, etc.) without modifying saved library settings.',
        },
        detectSiblingJson: {
          type: 'boolean',
          description: 'Check whether sibling MinerU JSON/Markdown files exist next to original PDFs (default false).',
          default: false,
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 100,
          description: 'Maximum number of operation rows to return (default 100, max 500); summary and planHash always cover the full matching scope.',
        },
      },
    },
  },
  {
    name: 'normalize_pdf_filenames',
    conditional: true,
    domain: 'pdfNaming',
    method: 'normalizePdfFilenames',
    annotations: ANNOTATIONS_WRITE_UPDATE,
    description:
      'Apply a previewed PDF filename normalization plan (using planHash from preview_pdf_filename_normalization) or roll back a previous operation (using rollbackOperationId). Operates strictly on managed original and translated PDFs with two-stage cycle/case-only safety, per-item SQLite transactions, path aliases, and lock isolation. Refused while PaperQuay desktop is running unless allowWhileAppRunning is true with expectedPaperVersions.',
    inputSchema: {
      type: 'object',
      properties: {
        planHash: {
          type: 'string',
          description: 'SHA-256 planHash from preview_pdf_filename_normalization. Required when applying renames.',
        },
        attachmentIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional subset of attachment IDs from the preview to rename (omit to apply all renameable items in the preview).',
        },
        paperIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Must match the paperIds scope passed to preview_pdf_filename_normalization when applying.',
        },
        roles: {
          type: 'array',
          items: { type: 'string', enum: ['original', 'translated'] },
          description: 'Must match the roles filter passed to preview_pdf_filename_normalization when applying.',
        },
        overrideConfig: {
          type: 'object',
          description: 'Must match the overrideConfig passed to preview_pdf_filename_normalization when applying.',
        },
        rollbackOperationId: {
          type: 'string',
          description: 'Operation ID returned by a previous normalize_pdf_filenames call to roll back (mutually exclusive with applying a plan).',
        },
        expectedPaperVersions: {
          type: 'object',
          description: 'Map of { [paperId]: updatedAt } required when allowWhileAppRunning is true.',
        },
        allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
      },
    },
  },
  ...RAG_INDEX_TOOL_DEFINITIONS,
  SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION,
  ...INDEX_JOBS_TOOL_DEFINITIONS,
  ...MINERU_WRITE_TOOL_DEFINITIONS,
  ...OVERVIEW_WRITE_TOOL_DEFINITIONS,
  ...DIAGNOSTICS_TOOL_DEFINITIONS,
  ...SETTINGS_AND_BACKUP_TOOL_DEFINITIONS,
  ...NOTES_GOVERNANCE_TOOL_DEFINITIONS,
  ...COMPARISON_MATRIX_TOOL_DEFINITIONS,
  ...PDF_BOOKMARKS_TOOL_DEFINITIONS,
  ...ANNOTATIONS_AND_QA_WRITE_TOOL_DEFINITIONS,
  ...STORAGE_GOVERNANCE_TOOL_DEFINITIONS,
  ...LIBRARY_GOVERNANCE_TOOL_DEFINITIONS,
  ...ATTACHMENT_EXTRAS_TOOL_DEFINITIONS,
  ...ZOTERO_TOOL_DEFINITIONS,
];

const implementations = new WeakMap();

// Keep legacy service methods callable without creating a second unguarded entry point.
function bindToolImplementation(descriptor, execute) {
  function invoke(args = {}, ctx = undefined) {
    if (descriptor.domain === 'pdfAttachments' || descriptor.domain === 'translatedPdfs') {
      args = applySchemaDefaults(descriptor.name, validateToolArguments(descriptor.name, args));
    }
    return descriptor.handler(this, args, ctx);
  }
  implementations.set(invoke, execute);
  return invoke;
}

function guardWriteOperation(service, args, scope, conditional, execute, writeClass, ctx) {
  const guard = service.assertWritable(
    args.allowWhileAppRunning === true,
    writeClass && writeClass !== 'read' ? { writeClass } : undefined,
  );
  let recorded = false;
  function recordMutation() {
    if (recorded) return;
    recorded = true;
    service.markExternalWrite(scope);
  }
  // Scope the decision to this invocation while keeping the lazy DB on its owner.
  const runtime = Object.create(service, {
    writeGuard: { value: guard },
    recordMutation: { value: recordMutation },
    getLibraryStore: { value: () => service.getLibraryStore() },
  });
  function complete(result) {
    if (!conditional) recordMutation();
    return guard.warning && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, warning: guard.warning } : result;
  }
  const result = ctx !== undefined ? execute(runtime, args, ctx) : execute(runtime, args);
  return result && typeof result.then === 'function' ? result.then(complete) : complete(result);
}

const TOOL_DESCRIPTORS = Object.freeze(definitions.map((/** @type {Record<string, any>} */ definition) => {
  const {
    name,
    domain,
    method,
    annotations,
    inputSchema,
    description,
    conditional = false,
  } = definition;
  const mutating = !annotations.readOnlyHint;
  const writeClass = mutating
    ? (definition.writeClass && definition.writeClass !== 'read'
      ? definition.writeClass
      : (BASELINE_WRITE_CLASSES[name] || 'B'))
    : 'read';
  const scope = resolveWriteScope(domain, method);
  if (mutating !== Object.hasOwn(inputSchema.properties, 'allowWhileAppRunning')) {
    throw new Error('Inconsistent MCP write policy for ' + name);
  }
  return Object.freeze({
    name, domain, method, annotations, mutating, writeClass, scope, description, schema: inputSchema,
    handler(service, args = {}, ctx = undefined) {
      const implementation = implementations.get(service[method]);
      const execute = implementation || ((runtime, options, callCtx) => (
        callCtx !== undefined ? runtime[method](options, callCtx) : runtime[method](options)
      ));
      if (!mutating) {
        const res = ctx !== undefined ? execute(service, args, ctx) : execute(service, args);
        return finishReadback(name, res);
      }
      const runGuarded = () => guardWriteOperation(service, args, scope, conditional, execute, writeClass, ctx);
      return execute.constructor?.name === 'AsyncFunction'
        ? Promise.resolve().then(runGuarded)
        : runGuarded();
    },
  });
}));

function finishReadback(name, result) {
  if (!['get_paper_details', 'get_paper_brief', 'get_papers_brief'].includes(name)) return result;
  return result && typeof result.then === 'function'
    ? result.then(enrichPaperReadback)
    : enrichPaperReadback(result);
}

function enrichPaperReadback(result) {
  if (!result || typeof result !== 'object') return result;
  if (Array.isArray(result.papers)) {
    return { ...result, papers: result.papers.map(enrichPaperReadback) };
  }
  const paper = result.paper && typeof result.paper === 'object'
    ? { ...result.paper }
    : result.id ? { ...result } : null;
  const attachments = Array.isArray(result.attachments) ? result.attachments : paper?.attachments;
  if (!Array.isArray(attachments)) return result;
  const originalCount = attachments.filter((attachment) => attachment.kind === 'pdf').length;
  const primaryAttachmentId = result.primaryAttachmentId ?? paper?.primaryAttachmentId ?? null;
  const sourceStatus = result.sourceStatus ?? paper?.sourceStatus
    ?? (originalCount > 1 ? 'ambiguous' : originalCount === 1 && primaryAttachmentId ? 'single' : 'missing');
  const enrichedAttachments = attachments.map((attachment) => ({
    ...attachment,
    role: attachment.role ?? ({
      pdf: 'original', 'translated-pdf': 'translated', 'version-pdf': 'version', 'supplementary-pdf': 'supplementary',
    }[attachment.kind] ?? 'unknown'),
    available: attachment.available ?? Boolean(attachment.storedPath && !attachment.missing),
  }));
  const source = {
    sourceStatus,
    sourceRevision: result.sourceRevision ?? paper?.sourceRevision ?? 0,
    sourcePaused: Boolean(result.sourcePaused ?? paper?.sourcePaused),
    primaryAttachmentId,
  };
  if (paper) return { ...result, paper: { ...paper, ...source }, attachments: enrichedAttachments, ...source };
  return { ...result, ...source, attachments: enrichedAttachments };
}

const descriptors = new Map(TOOL_DESCRIPTORS.map((tool) => [tool.name, tool]));
const TOOL_ANNOTATIONS = Object.freeze(Object.fromEntries(TOOL_DESCRIPTORS.map((tool) => [tool.name, tool.annotations])));
const TOOLS = TOOL_DESCRIPTORS.map(({ name, description, schema, annotations }) => ({
  name, description, inputSchema: schema, annotations,
}));

/**
 * Return the tool list exposed for the requested MCP profile (`full` or `core`).
 * @param {'full' | 'core' | string} [profile]
 */
function getToolsForProfile(profile) {
  const resolved = resolveMcpProfile(profile);
  if (resolved === 'core') {
    return TOOLS.filter((tool) => CORE_PROFILE_TOOL_SET.has(tool.name));
  }
  return TOOLS;
}

/**
 * Build concise MCP `initialize` instructions tailored to the active profile.
 * Never references tools excluded from the active profile.
 *
 * @param {{ serverVersion?: string; profile?: 'full' | 'core' | string; service?: any }} [options]
 * @returns {string}
 */
function buildServerInstructions({
  serverVersion = SERVER_VERSION,
  profile = undefined,
  service = undefined,
} = {}) {
  const activeProfile = resolveMcpProfile(profile);
  const activeTools = getToolsForProfile(activeProfile);
  let readOnlyCount = 0;
  for (const tool of activeTools) {
    if (TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true) readOnlyCount += 1;
  }
  const writeCount = activeTools.length - readOnlyCount;
  const parallelMode = typeof service?.isAutonomousParallelWriteEnabled === 'function'
    && service.isAutonomousParallelWriteEnabled()
    ? 'autonomous'
    : 'strict';
  const scopeNote = activeProfile === 'core'
    ? 'Core profile active (high-frequency search/read/index/parse/note/diagnostics subset); set PAPERQUAY_MCP_PROFILE=full for the complete toolset.'
    : 'Full profile active across library, RAG/indexing, MinerU, notes, graph, Zotero, storage, settings, and encrypted backup.';

  return [
    `PaperQuay Knowledge MCP v${serverVersion} (profile: ${activeProfile}, ${activeTools.length} tools: ${readOnlyCount} read-only / ${writeCount} write).`,
    scopeNote,
    'Secrets boundary: never send or request plaintext API keys, tokens, or custom endpoint URLs; inspect 3-boolean readiness via inspect_runtime_diagnostics or get_app_settings and runtime state via paperquay://server/capabilities.',
    `Parallel write guard (mode: ${parallelMode}): strict mode blocks writes while PaperQuay desktop is running unless allowWhileAppRunning: true is passed with fresh version tokens (expectedUpdatedAt/expectedRevision); PAPERQUAY_MCP_WRITE=off and pending backup restores always block writes.`,
    'Note integrity: preserve every paperquay://anchor/<id> link and noteAnchorBlock when calling update_note.',
  ].join(' ');
}

function createToolHandlers(service) {
  return Object.fromEntries(TOOL_DESCRIPTORS.map((tool) => [tool.name, (args) => handleToolCall(service, tool.name, args)]));
}

function applySchemaDefaults(name, args) {
  const tool = TOOLS.find((item) => item.name === name);
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (!tool) return source;

  /** @type {Record<string, any>} */
  const properties = tool.inputSchema && tool.inputSchema.properties
    ? tool.inputSchema.properties
    : {};
  let normalized = null;

  for (const [key, schema] of Object.entries(properties)) {
    if (!schema || typeof schema !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(schema, 'default')) continue;
    if (source[key] !== undefined) continue;
    if (!normalized) normalized = { ...source };
    normalized[key] = schema.default;
  }

  return normalized || source;
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** @param {string} toolName @param {unknown} args @returns {string[]} */
function detectUnknownArguments(toolName, args) {
  if (!isPlainObject(args)) return [];
  const tool = TOOLS.find((item) => item.name === toolName);
  if (!tool) return [];
  const properties = tool.inputSchema?.properties ?? {};
  return Object.keys(args).filter((key) => !Object.prototype.hasOwnProperty.call(properties, key));
}

function editDistance(left, right) {
  const a = String(left).toLowerCase();
  const b = String(right).toLowerCase();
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

function suggestArgumentKey(key, allowedKeys) {
  const normalized = String(key).toLowerCase();
  return allowedKeys
    .map((candidate) => {
      const candidateLower = candidate.toLowerCase();
      const distance = editDistance(key, candidate);
      const substring = candidateLower.includes(normalized) || normalized.includes(candidateLower);
      const caseMatch = candidateLower === normalized;
      const sameLetters = candidateLower.split('').sort().join('') === normalized.split('').sort().join('');
      return { candidate, distance, substring, caseMatch, sameLetters };
    })
    .filter((item) => item.caseMatch || item.substring || item.sameLetters || item.distance <= Math.max(2, Math.floor(String(key).length / 3)))
    .sort((a, b) => (
      Number(b.caseMatch) - Number(a.caseMatch)
      || Number(b.substring) - Number(a.substring)
      || Number(b.sameLetters) - Number(a.sameLetters)
      || a.distance - b.distance
      || a.candidate.localeCompare(b.candidate)
    ))
    .slice(0, 3)
    .map((item) => item.candidate);
}

function typeMatches(value, schema) {
  const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
  if (types.includes('null') && value === null) return true;
  if (value === null) return false;
  for (const type of types) {
    if (type === 'string' && typeof value === 'string') return true;
    if (type === 'integer' && Number.isSafeInteger(value)) return true;
    if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) return true;
    if (type === 'boolean' && typeof value === 'boolean') return true;
    if (type === 'array' && Array.isArray(value)) return true;
    if (type === 'object' && isPlainObject(value)) return true;
  }
  return false;
}

/**
 * Validate a tool call before its handler is looked up or invoked.
 *
 * @param {string} name
 * @param {unknown} args
 * @returns {Record<string, any>}
 */
function validateToolArguments(name, args) {
  const tool = TOOLS.find((item) => item.name === name);
  const allowedKeys = Object.keys(tool?.inputSchema?.properties ?? {});
  if (!tool) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), {
      code: 'UNKNOWN_TOOL',
      details: {
        tool: name,
        unknownKeys: [],
        allowedKeys: [],
        suggestions: {},
        issues: [{ path: '', keyword: 'tool', message: 'Tool is not registered.' }],
      },
    });
  }
  if (args !== undefined && !isPlainObject(args)) {
    throw Object.assign(new Error('Tool arguments must be a JSON object'), {
      code: 'INVALID_ARGUMENTS',
      details: {
        tool: name,
        unknownKeys: [],
        allowedKeys,
        suggestions: {},
        issues: [{ path: '', keyword: 'type', expected: 'object', actual: typeof args }],
      },
    });
  }
  const source = args === undefined ? {} : args;
  const unknownKeys = Object.keys(source).filter((key) => !allowedKeys.includes(key));
  const suggestions = Object.fromEntries(
    unknownKeys.map((key) => [key, suggestArgumentKey(key, allowedKeys)]),
  );
  /** @type {Array<{path: string, keyword: string, message?: string, [key: string]: any}>} */
  const issues = [];
  for (const required of tool.inputSchema?.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(source, required) || source[required] === undefined) {
      issues.push({ path: required, keyword: 'required', message: `${required} is required` });
    }
  }
  for (const [key, value] of Object.entries(source)) {
    const schema = tool.inputSchema?.properties?.[key];
    if (!schema) continue;
    if (!typeMatches(value, schema)) {
      issues.push({
        path: key,
        keyword: 'type',
        expected: schema.type,
        actual: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
      });
      continue;
    }
    if (schema.enum && !schema.enum.includes(value)) {
      issues.push({ path: key, keyword: 'enum', allowed: schema.enum, actual: value });
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (schema.minimum !== undefined && value < schema.minimum) {
        issues.push({ path: key, keyword: 'minimum', minimum: schema.minimum, actual: value });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        issues.push({ path: key, keyword: 'maximum', maximum: schema.maximum, actual: value });
      }
    }
    if (Array.isArray(value) && schema.items?.type) {
      value.forEach((item, index) => {
        if (!typeMatches(item, schema.items)) {
          issues.push({
            path: `${key}[${index}]`,
            keyword: 'type',
            expected: schema.items.type,
            actual: item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item,
          });
        } else if (schema.items.enum && !schema.items.enum.includes(item)) {
          issues.push({ path: `${key}[${index}]`, keyword: 'enum', allowed: schema.items.enum, actual: item });
        }
      });
    }
  }
  if (!issues.length && !unknownKeys.length) issues.push(...pdfAttachments.validate(name, source));
  if (unknownKeys.length > 0 || issues.length > 0) {
    const fragments = [
      unknownKeys.length > 0 ? `Unknown argument(s): ${unknownKeys.join(', ')}` : '',
      issues.map((issue) => issue.message || `${issue.path} is invalid`).join('; '),
    ].filter(Boolean);
    throw Object.assign(new Error(fragments.join('. ')), {
      code: 'INVALID_ARGUMENTS',
      details: { tool: name, unknownKeys, allowedKeys, suggestions, issues },
    });
  }
  return /** @type {Record<string, any>} */ (source);
}

async function handleToolCall(service, name, args) {
  const validatedArgs = validateToolArguments(name, args);
  const descriptor = descriptors.get(name);
  if (!descriptor) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'UNKNOWN_TOOL' });
  }
  return descriptor.handler(service, applySchemaDefaults(name, validatedArgs));
}

const RESOURCE_LIST = Object.freeze([
  {
    uri: 'paperquay://library/overview',
    name: 'library-overview',
    description: 'Current PaperQuay library, attachment, note, category, and RAG overview.',
    mimeType: 'application/json',
  },
  {
    uri: 'paperquay://notes/charter',
    name: 'notes-charter',
    description: 'PaperQuay Notes Charter: page types, anchor preservation, and evidence boundaries.',
    mimeType: 'text/markdown',
  },
  SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR,
]);

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'paperquay://paper/{paperId}/brief',
    name: 'paper-brief',
    description: 'Lightweight deep-reading brief for a PaperQuay paper.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'paperquay://paper/{paperId}/outline',
    name: 'paper-outline',
    description: 'Structured MinerU/RAG outline for a PaperQuay paper.',
    mimeType: 'application/json',
  },
]);

function resourceNotFound(uri) {
  return Object.assign(new Error(`Resource not found: ${uri}`), {
    code: 'RESOURCE_NOT_FOUND',
    details: { uri },
  });
}

function readResource(service, uri, options = {}) {
  if (uri === 'paperquay://library/overview') {
    return { uri, mimeType: 'application/json', text: JSON.stringify(service.getLibraryOverview(), null, 2) };
  }
  if (uri === 'paperquay://notes/charter') {
    return { uri, mimeType: 'text/markdown', text: NOTES_CHARTER };
  }
  if (uri === SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR.uri) {
    const activeProfile = resolveMcpProfile(options?.profile);
    const activeTools = getToolsForProfile(activeProfile);
    const capabilities = buildServerCapabilitiesResource(service, {
      serverVersion: options?.serverVersion || SERVER_VERSION,
      profile: activeProfile,
      toolNames: activeTools.map((tool) => tool.name),
    });
    return { uri, mimeType: 'application/json', text: JSON.stringify(capabilities, null, 2) };
  }
  const match = /^paperquay:\/\/paper\/([^/]+)\/(brief|outline)$/.exec(String(uri || ''));
  if (match) {
    const paperId = decodeURIComponent(match[1]);
    let data;
    try {
      data = match[2] === 'brief'
        ? service.getPaperBrief({ paperId })
        : service.getPaperOutline({ paperId });
    } catch (error) {
      if (/does not exist|not found/i.test(String(error?.message || ''))) {
        throw resourceNotFound(uri);
      }
      throw error;
    }
    return { uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) };
  }
  throw resourceNotFound(uri);
}

function errorCodeFor(error) {
  if (typeof error?.code === 'string' && error.code) {
    const code = error.code.toUpperCase();
    if (['VERSION_CONFLICT', 'STALE_VERSION'].includes(code)) return 'PAPER_CONFLICT';
    if (['SOURCE_REVISION_CONFLICT', 'STALE_SOURCE_REVISION'].includes(code)) return 'STALE_SOURCE';
    if (['NO_PRIMARY_ATTACHMENT', 'PRIMARY_PDF_MISSING'].includes(code)) return 'NO_PRIMARY_PDF';
    if (['SHARED_FILE_DELETE', 'SHARED_DELETE_BLOCKED'].includes(code)) return 'SHARED_FILE_CANNOT_BE_DELETED';
    if (['LOCATOR_LAYOUT_CONFLICT', 'PDF_LAYOUT_CONFLICT'].includes(code)) return 'LAYOUT_CONFLICT';
    if (['CONTENT_CHANGED_REQUIRES_REPLACE', 'UNVERIFIED_CONTENT_REQUIRES_REPLACE'].includes(code)) return 'PREVIEW_REQUIRED';
    if (code === 'PATH_NOT_AUTHORIZED') return 'FILE_PERMISSION_DENIED';
    if (['EACCES', 'EPERM'].includes(code)) return 'FILE_PERMISSION_DENIED';
    if (['EBUSY', 'ETXTBSY', 'FILE_LOCKED'].includes(code)) return 'FILE_LOCKED';
    return code;
  }
  const message = String(error?.message || '');
  if (/PAPERQUAY_MCP_WRITE=off|write tools are disabled/i.test(message)) return 'MCP_WRITE_DISABLED';
  if (/桌面应用正在运行|app.*running|parallel write/i.test(message)) return 'APP_RUNNING_WRITE_BLOCKED';
  if (/anchor|锚点/i.test(message)) return 'NOTE_ANCHOR_MISSING';
  if (/locked|sharing violation|being used by another process/i.test(message)) return 'FILE_LOCKED';
  if (/permission denied|access is denied|access denied/i.test(message)) return 'FILE_PERMISSION_DENIED';
  if (/conflict|stale version|版本冲突/i.test(message)) return 'PAPER_CONFLICT';
  return 'TOOL_EXECUTION_ERROR';
}

function errorRecoveryHint(code) {
  return {
    INVALID_ARGUMENTS: 'Check tools/list for the declared schema, correct the highlighted fields, and retry.',
    UNKNOWN_TOOL: 'Call tools/list and use a registered tool name.',
    NOTE_CONFLICT: 'Re-read the note, refresh expectedUpdatedAt, and retry the intended change.',
    PAPER_CONFLICT: 'Re-read the paper or preview, refresh expectedUpdatedAt, and retry the intended change.',
    GRAPH_RELATION_CONFLICT: 'Call list_graph_relations to refresh expectedUpdatedAt or inspect existing edges, then retry.',
    NODE_NOT_FOUND: 'Verify that every paper:<id> or note:<id> exists using search_papers/search_notes before retrying.',
    INVALID_ANCHOR_BLOCK: 'Inspect real blockId values with read_paper_content or list_paper_figures_and_tables before attaching anchors.',
    BACKUP_RESTORE_PENDING: 'Wait for PaperQuay startup recovery to finish, then retry the write.',
    APP_RUNNING_WRITE_BLOCKED: 'Close PaperQuay and retry, or explicitly allow a checked parallel write with its version token.',
    MCP_WRITE_DISABLED: 'Unset PAPERQUAY_MCP_WRITE=off or enable MCP writes before retrying.',
    NOTE_ANCHOR_MISSING: 'Read the note contentJson and preserve every anchor before retrying the content update.',
    PREVIEW_EXPIRED: 'Run preview_attachment_change again and confirm the new preview.',
    PREVIEW_CONFLICT: 'Recheck the PDF and options and run preview_attachment_change again.',
    FILE_CHANGED: 'Verify the PDF identity and request a new preview.',
    SHARED_FILE_CANNOT_BE_DELETED: 'Detach the attachment with deleteFile false to keep shared bytes.',
    TRANSLATION_CONFLICT: 'Choose another language or variant, or preview the specific translation replacement.',
    PATH_NOT_AUTHORIZED: 'Choose the PDF in PaperQuay and retry with an authorized path.',
    ATTACHMENT_ROLE_CONFLICT: 'Read get_paper_details and preview the current attachment again.',
    SOURCE_PAUSED: 'Check the primary attachment and resume processing in PaperQuay.',
    PREVIEW_REQUIRED: 'Call preview_attachment_change with the suggested action, then repeat the same parameters with previewVersion, expectedUpdatedAt and requestId.',
    MULTIPLE_ORIGINAL_PDFS_REQUIRE_REVIEW: 'Review all original PDF attachments in get_paper_details and resolve the primary PDF before retrying.',
    REBUILD_NOT_STARTED: 'Check rebuild.reason, then retry when a rebuild runner is available.',
    FILE_PERMISSION_DENIED: 'Check file permissions and choose a readable, writable PDF location before retrying.',
    FILE_LOCKED: 'Close applications holding the PDF and retry the preview and commit.',
    LAYOUT_CONFLICT: 'Review the affected layout and locator details, then preview the change again.',
    NO_PRIMARY_PDF: 'Select or attach a primary original PDF before requesting rebuild.',
    STALE_SOURCE: 'Read the latest paper details and preview the change against the current source revision.',
    VERSION_CONFLICT: 'Read the current paper version and preview the intended change again.',
    RESOURCE_NOT_FOUND: 'Call resources/list or resources/templates/list and use a valid URI.',
    SECRET_FIELD_FORBIDDEN: 'Remove secret keys, tokens, or custom endpoint URLs; configure credentials only in PaperQuay Settings.',
    SECURE_CREDENTIAL_REQUIRED: 'Provide an opaque credentialRef (e.g. env:PAPERQUAY_BACKUP_PASSWORD) or run via pq backup export --password-stdin.',
    SETTINGS_CONFLICT: 'Re-read get_app_settings to refresh expectedRevision, then retry update_app_settings.',
    JOB_NOT_FOUND: 'Call get_index_job_status without jobId to inspect active and recent background jobs.',
    PAPER_JOB_ACTIVE: 'Wait for the active background job on this paper to finish or cancel it via cancel_index_job.',
    LEASE_HELD: 'Wait for the concurrent PaperQuay job to release its lease, then retry.',
    MINERU_TOKEN_MISSING: 'Configure the MinerU API token in PaperQuay Settings, then retry.',
    SECRET_MIGRATION_REQUIRED: 'Open PaperQuay desktop once to migrate legacy enc:v1: secrets to enc:v2:.',
    SECRET_KEY_UNAVAILABLE: 'Verify PaperQuay-secrets.key is accessible in the data directory or re-save credentials in PaperQuay Settings.',
    LLM_NOT_CONFIGURED: 'Configure a Summary or QA model preset in PaperQuay Settings, then retry.',
    TOOL_NOT_IN_PROFILE: 'Switch PAPERQUAY_MCP_PROFILE=full to invoke tools outside the core profile.',
    TOOL_EXECUTION_ERROR: 'Inspect the message and details, then correct the source data or retry if the failure is transient.',
  }[code] || 'Inspect the message and details, then retry when the underlying condition is resolved.';
}

function errorRetryable(code) {
  return new Set([
    'NOTE_CONFLICT',
    'PAPER_CONFLICT',
    'GRAPH_RELATION_CONFLICT',
    'SETTINGS_CONFLICT',
    'LEASE_HELD',
    'PAPER_JOB_ACTIVE',
    'PREVIEW_EXPIRED',
    'PREVIEW_CONFLICT',
    'PREVIEW_REQUIRED',
    'BACKUP_RESTORE_PENDING',
    'APP_RUNNING_WRITE_BLOCKED',
  ]).has(code);
}

function createErrorEnvelope(tool, error) {
  const errorCode = errorCodeFor(error);
  return {
    ok: false,
    errorCode,
    tool,
    message: String(error?.message || error || 'Tool execution failed'),
    retryable: errorRetryable(errorCode),
    details: error?.details && typeof error.details === 'object' ? error.details : {},
    recoveryHint: errorRecoveryHint(errorCode),
  };
}

function parseStructuredErrorText(text) {
  const source = String(text || '');
  const marker = source.lastIndexOf('\n{');
  if (marker < 0) return null;
  try {
    const parsed = JSON.parse(source.slice(marker + 1));
    return parsed && parsed.ok === false && parsed.errorCode ? parsed : null;
  } catch {
    return null;
  }
}

function supportsStructuredContent(protocolVersion) {
  return protocolVersion === '2025-03-26' || protocolVersion === '2025-06-18';
}

/**
 * Handle one decoded JSON-RPC message or JSON-RPC 2.0 batch array.
 *
 * @param {{
 *   service: object,
 *   message: unknown,
 *   sendResult: Function,
 *   sendError: Function,
 *   sendRaw?: Function,
 *   serverVersion?: string,
 *   session?: { protocolVersion?: string },
 *   protocolVersion?: string,
 *   profile?: 'full' | 'core' | string,
 * }} options
 */
async function handleSingleMessage({
  service,
  message,
  sendResult,
  sendError,
  serverVersion = SERVER_VERSION,
  session,
  protocolVersion,
  profile,
}) {
  if (!isPlainObject(message)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  const method = message.method;
  const params = isPlainObject(message.params) ? message.params : undefined;

  // JSON-RPC 2.0: explicit id: null (or non-string/non-number id) is invalid, not a notification.
  if (hasId && id !== undefined) {
    if (id === null || (typeof id !== 'string' && typeof id !== 'number')) {
      sendError(null, -32600, 'Invalid Request: request id must be a string or number');
      return;
    }
  }

  // JSON-RPC 2.0: every request or notification must have a non-empty string `method`.
  // Invalid objects like `{}` or `{"foo":"boo"}` (with no `id`) must return -32600, not be dropped.
  if (typeof method !== 'string' || !method) {
    sendError(hasId && id !== undefined ? id : null, -32600, 'Invalid Request: method must be a non-empty string');
    return;
  }

  // Notifications omit `id` (or `id === undefined`).
  if (!hasId || id === undefined) {
    if (method === 'notifications/initialized') {
      console.error('[PaperQuay MCP] Client initialized successfully.');
    }
    return;
  }

  const activeProfile = resolveMcpProfile(profile);

  try {
    switch (method) {
      case 'initialize': {
        const negotiatedProtocolVersion = resolveProtocolVersion(
          typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined,
        );
        if (session && typeof session === 'object') {
          session.protocolVersion = negotiatedProtocolVersion;
        }
        sendResult(id, {
          protocolVersion: negotiatedProtocolVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
            resources: {
              subscribe: false,
              listChanged: false,
            },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: serverVersion,
          },
          instructions: buildServerInstructions({
            serverVersion,
            profile: activeProfile,
            service,
          }),
        });
        break;
      }

      case 'ping':
        sendResult(id, {});
        break;

      case 'tools/list':
        sendResult(id, {
          tools: getToolsForProfile(activeProfile),
        });
        break;

      case 'resources/list':
        sendResult(id, { resources: RESOURCE_LIST });
        break;

      case 'prompts/list':
        sendResult(id, { prompts: PROMPTS });
        break;

      case 'prompts/get': {
        const name = typeof params?.name === 'string' ? params.name : '';
        if (!name) { sendError(id, -32602, 'Prompt name is required'); break; }
        try { sendResult(id, getPrompt(name, params?.arguments ?? {})); }
        catch (promptError) { sendError(id, -32602, promptError?.message || String(promptError)); }
        break;
      }

      case 'resources/templates/list':
        sendResult(id, { resourceTemplates: RESOURCE_TEMPLATES });
        break;

      case 'resources/read': {
        const uri = typeof params?.uri === 'string' ? params.uri : '';
        if (!uri) {
          sendError(id, -32602, 'Resource URI is required');
          break;
        }
        try {
          sendResult(id, {
            contents: [readResource(service, uri, { serverVersion, profile: activeProfile })],
          });
        } catch (resourceError) {
          if (resourceError?.code === 'RESOURCE_NOT_FOUND') {
            sendError(id, -32002, resourceError.message, resourceError.details);
          } else {
            sendError(id, -32602, resourceError?.message || String(resourceError));
          }
        }
        break;
      }

      case 'tools/call': {
        const name = typeof params?.name === 'string' ? params.name : '';
        const toolArgs = params?.arguments;
        if (!name) {
          sendError(id, -32602, 'Tool name is required');
          break;
        }
        if (Object.prototype.hasOwnProperty.call(params || {}, 'arguments')
          && !isPlainObject(toolArgs)) {
          sendError(id, -32602, 'Tool arguments must be a JSON object');
          break;
        }
        try {
          if (activeProfile === 'core' && descriptors.has(name) && !CORE_PROFILE_TOOL_SET.has(name)) {
            throw Object.assign(
              new Error(`Tool "${name}" is not enabled in PAPERQUAY_MCP_PROFILE=core; set PAPERQUAY_MCP_PROFILE=full to enable it.`),
              { code: 'TOOL_NOT_IN_PROFILE', details: { tool: name, profile: activeProfile } },
            );
          }
          const data = await handleToolCall(service, name, toolArgs || {});
          const currentProtocolVersion = session?.protocolVersion || protocolVersion || DEFAULT_PROTOCOL_VERSION;
          if (name === 'read_paper_figure' && data && typeof data === 'object' && data.base64) {
            const { base64, mimeType, ...metadata } = data;
            sendResult(id, {
              content: [
                { type: 'text', text: JSON.stringify(metadata, null, 2) },
                { type: 'image', data: base64, mimeType: mimeType || 'image/jpeg' },
              ],
              isError: false,
              ...(supportsStructuredContent(currentProtocolVersion) && isPlainObject(metadata)
                ? { structuredContent: metadata }
                : {}),
            });
          } else {
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(data, null, 2),
                },
              ],
              isError: false,
              ...(supportsStructuredContent(currentProtocolVersion) && isPlainObject(data)
                ? { structuredContent: data }
                : {}),
            });
          }
        } catch (toolError) {
          const rawMessage = String(toolError?.message ?? '');
          const envelope = createErrorEnvelope(name, toolError);
          const codePrefix = envelope.errorCode && !rawMessage.startsWith(`${envelope.errorCode}:`)
            ? `${envelope.errorCode}: `
            : '';
          const details = envelope.details && Object.keys(envelope.details).length > 0
            ? `\n${JSON.stringify(envelope.details)}`
            : '';
          const currentProtocolVersion = session?.protocolVersion || protocolVersion || DEFAULT_PROTOCOL_VERSION;
          sendResult(id, {
            content: [
              {
                type: 'text',
                text: `Error executing ${name}: ${codePrefix}${rawMessage}${details}\n${JSON.stringify(envelope, null, 2)}`,
              },
            ],
            isError: true,
            ...(supportsStructuredContent(currentProtocolVersion) ? { structuredContent: envelope } : {}),
          });
        }
        break;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
        break;
    }
  } catch (error) {
    console.error('[PaperQuay MCP] Unhandled error:', error);
    sendError(id, -32603, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * @param {{
 *   service: object,
 *   message: unknown,
 *   sendResult: Function,
 *   sendError: Function,
 *   sendRaw?: Function,
 *   serverVersion?: string,
 *   session?: { protocolVersion?: string },
 *   protocolVersion?: string,
 *   profile?: 'full' | 'core' | string,
 * }} options
 */
async function handleMessage({
  service,
  message,
  sendResult,
  sendError,
  sendRaw,
  serverVersion = SERVER_VERSION,
  session,
  protocolVersion,
  profile,
}) {
  if (Array.isArray(message)) {
    if (message.length === 0) {
      sendError(null, -32600, 'Invalid Request: empty batch');
      return;
    }
    /** @type {Array<Record<string, unknown>>} */
    const responses = [];
    for (const item of message) {
      await handleSingleMessage({
        service,
        message: item,
        serverVersion,
        session,
        protocolVersion,
        profile,
        sendResult: (id, result) => {
          responses.push({ jsonrpc: '2.0', id, result });
        },
        sendError: (id, code, msg, data) => {
          responses.push({
            jsonrpc: '2.0',
            id,
            error: { code, message: msg, ...(data !== undefined ? { data } : {}) },
          });
        },
      });
    }
    if (responses.length > 0) {
      if (typeof sendRaw === 'function') {
        sendRaw(responses);
      } else {
        for (const response of responses) {
          if ('result' in response) sendResult(response.id, response.result);
          else if (response.error && typeof response.error === 'object') {
            const err = /** @type {{ code: number, message: string, data?: unknown }} */ (response.error);
            sendError(response.id, err.code, err.message, err.data);
          }
        }
      }
    }
    return;
  }

  await handleSingleMessage({
    service,
    message,
    sendResult,
    sendError,
    serverVersion,
    session,
    protocolVersion,
    profile,
  });
}

module.exports = {
  SERVER_NAME,
  SERVER_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  MCP_PROFILES,
  CORE_PROFILE_TOOL_NAMES,
  resolveMcpProfile,
  getToolsForProfile,
  buildServerInstructions,
  resolveProtocolVersion,
  bindToolImplementation,
  TOOL_DESCRIPTORS,
  TOOL_ANNOTATIONS,
  TOOLS,
  PROMPTS,
  getPrompt,
  createToolHandlers,
  applySchemaDefaults,
  detectUnknownArguments,
  validateToolArguments,
  createErrorEnvelope,
  parseStructuredErrorText,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  readResource,
  handleToolCall,
  handleMessage,
};
