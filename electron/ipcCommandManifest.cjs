'use strict';

function objectSchema(properties = {}, { required = [], additionalProperties = false } = {}) {
  return { type: 'object', properties, required, additionalProperties };
}

function noteExportSchema(key) {
  return objectSchema({
    [key]: { type: 'string' },
    targetDir: { type: 'string' },
    format: { enum: ['markdown', 'html', 'pdf'] },
    citationStyle: { enum: ['none', 'gbt7714', 'apa7', 'ieee'] },
    extractImages: { type: 'boolean' },
  }, { required: [key, 'targetDir', 'format'] });
}

function stringArraySchema() {
  return { type: 'array', items: { type: 'string' } };
}

const optionalString = { type: ['string', 'null'] };

const string = { type: 'string' };
const bool = { type: 'boolean' };
const record = { type: 'object' };
const count = { type: 'integer', minimum: 0 };
const pageNumber = { type: 'integer', minimum: 1 };
const bookmark = fields({
  id: string, paperId: string, pageNumber, title: string, color: optionalString, note: optionalString,
  createdAt: count, updatedAt: count,
}, ['id', 'paperId', 'pageNumber', 'title', 'createdAt', 'updatedAt']);
const matrixColumn = fields({ id: string, label: string, prompt: string }, ['id', 'label']);
const matrix = fields({
  id: string, title: string, paperIds: stringArraySchema(), columns: { type: 'array', items: matrixColumn },
  createdAt: count, updatedAt: count,
});
const cellFields = {
  matrixId: string, paperId: string, columnId: string, value: string, quote: optionalString,
  pageIndex: { type: ['integer', 'null'], minimum: 0 }, blockId: optionalString, editedByUser: bool,
};
const cellKeys = ['matrixId', 'paperId', 'columnId', 'value'];
const cell = fields({
  ...cellFields, id: string, status: { enum: ['idle', 'running', 'done', 'error'] }, error: optionalString, updatedAt: count,
}, [...cellKeys, 'id', 'status', 'editedByUser', 'updatedAt']);
const cells = { type: 'array', items: cell };
const missingPaper = fields({
  key: string, title: string, authors: stringArraySchema(), year: { type: ['integer', 'null'] },
  doi: optionalString, arxivId: optionalString, citationCount: count,
  citingPaperIds: stringArraySchema(), citingPaperTitles: stringArraySchema(),
}, ['key', 'title', 'authors', 'citationCount', 'citingPaperIds', 'citingPaperTitles']);
const cluster = fields({
  id: string, reason: { enum: ['sha256', 'doi', 'title'] }, confidence: { type: 'number', minimum: 0, maximum: 1 },
  paperIds: stringArraySchema(), suggestedPrimaryId: string,
});

function fields(properties, required = Object.keys(properties)) {
  return objectSchema(properties, { required });
}

function requestSchema(properties = {}, required = Object.keys(properties)) {
  return fields({ request: objectSchema(properties, { required, additionalProperties: true }) });
}

const pdfChange = {
  paperId: string, action: { enum: ['attach-original', 'replace', 'remove', 'relocate', 'swap', 'demote',
    'set-primary', 'resolve-primary', 'attach-version', 'attach-supplementary', 'attach-translation', 'replace-translation',
    'update-translation', 'update-version'] },
  attachmentId: string, originalAttachmentId: optionalString, sourcePath: string, newPath: string,
  language: optionalString, variant: { enum: ['default', 'standard', 'sbs'] },
  importMode: { enum: ['copy', 'keep'] }, oldDisposition: { enum: ['detach', 'translated', 'version', 'delete'] },
  label: string, source: string, versionDate: string, deleteFile: bool, rebuild: bool,
};
const pdfStrings = stringArraySchema();
const pdfPage = { cursor: count, limit: pageNumber };
const pdfState = fields({
  paperId: string, state: string, sourceStatus: string, primaryAttachmentId: optionalString, sourceRevision: count,
  sourcePaused: bool, candidateAttachmentIds: pdfStrings, contentHash: optionalString, warnings: pdfStrings,
}, ['paperId', 'state', 'primaryAttachmentId', 'sourceRevision', 'candidateAttachmentIds', 'contentHash', 'warnings']);

const exportOptions = {
  type: ['object', 'null'],
  properties: {
    includeMineruText: bool, includeMineruImages: bool, includeMineruCache: bool,
    includeDerived: bool, includeRag: bool, includeRendererState: bool, includePdfs: bool, includeVault: bool,
    compressionLevel: { enum: ['fast', 'standard', 'none'] },
  },
};

const approvedRoots = {
  type: 'array',
  items: fields({
    path: string, access: { enum: ['read', 'write', 'readwrite'] }, source: string, addedAt: { type: 'number' },
  }, ['path', 'access']),
};
const ragDocument = { documentKey: string, sourceType: string };
const ragSnapshot = { ...ragDocument, sourceSignature: string, embeddingModelKey: string };
const overviewDocument = {
  documentKey: string,
  sourceType: optionalString,
  sourceRevision: { type: ['integer', 'null'], minimum: 0 },
  expectedSourceSignature: optionalString,
  docType: { type: ['string', 'null'], enum: ['thesis', 'textbook', 'report', 'manual', 'paper', null] },
};
const overviewGranularity = { type: ['string', 'null'], enum: ['compact', 'standard', 'detailed', null] };
const overviewSynthesisMode = { type: ['string', 'null'], enum: ['full', 'executive_only', 'selected_chapters', 'repair_corrupted', null] };
const overviewExportScope = { type: ['string', 'null'], enum: ['executive_and_body', 'all', null] };
const overviewExportMode = { type: ['string', 'null'], enum: ['create', 'update', null] };
const refreshDocumentStructure = {
  ...overviewDocument,
  expectedStructureFingerprint: optionalString,
  useAiArbitration: bool,
  llmConfig: { type: ['object', 'null'] },
};
const chunks = { type: 'array', items: record };

const COMMAND_SCHEMAS = {
  app_update_check: { args: objectSchema() },
  app_update_download: { args: objectSchema() },
  app_update_get_status: { args: objectSchema() },
  app_update_install: { args: objectSchema() },
  app_update_open_release_page: { args: objectSchema({ url: string }) },
  backup_get_status: { args: objectSchema() },
  backup_select_destination: { args: objectSchema() },
  backup_select_library_dir: { args: objectSchema() },
  backup_select_package: { args: objectSchema() },
  backup_select_vault_dir: { args: objectSchema() },
  capture_system_screenshot: { args: objectSchema() },
  clipboard_read_text: { main: true, sync: true, args: objectSchema() },
  clipboard_write_text: { main: true, args: fields({ text: string }) },
  external_write_state: { args: objectSchema() },
  extract_literature_metadata_openai_compatible: { args: fields({ options: record }) },
  finish_mineru_cache_reparse: { args: fields({ directory: string, success: bool }) },
  get_app_default_paths: { args: objectSchema() },
  knowledge_graph_cache_stats: { args: objectSchema() },
  knowledge_graph_get: { args: objectSchema({ request: record }) },
  knowledge_graph_invalidate_cache: { args: objectSchema() },
  knowledge_graph_list_relations: { args: objectSchema() },
  library_assign_paper_category: { args: requestSchema({ paperId: string, categoryId: string }) },
  library_count_papers: { args: objectSchema({ request: record }) },
  library_create_category: { args: requestSchema({ name: string, parentId: optionalString }, ['name']) },
  library_delete_category: { args: fields({ categoryId: string }) },
  library_cancel_fetch_all_references: {
    args: objectSchema(),
    result: objectSchema({ ok: bool, cancelled: bool }, { required: ['ok', 'cancelled'] }),
  },
  library_fetch_all_references: { args: objectSchema({ force: bool }) },
  library_fetch_paper_references: { args: fields({ paperId: string, force: bool }, ['paperId']) },
  library_get_paper: { args: fields({ paperId: string }) },
  library_get_paper_references: { args: fields({ paperId: string }) },
  library_get_paper_summary: { args: fields({ paperId: string }) },
  library_get_settings: { args: objectSchema() },
  library_init: { args: objectSchema() },
  library_inspect_pdf_assets: { args: objectSchema() },
  library_preview_pdf_locators: {
    args: fields({ request: fields({ paperId: string, attachmentId: string }) }),
    result: { type: 'array', items: record },
  },
  library_save_pdf_locator: {
    args: fields({ request: fields({ paperId: string, attachmentId: string, noteId: string, anchorId: string,
      action: { enum: ['accept', 'skip', 'undo'] }, pageNumber, token: string },
    ['paperId', 'attachmentId', 'noteId', 'anchorId', 'action', 'token']) }),
    result: record,
  },
  library_resolve_pdf_locator: {
    args: fields({ request: fields({ paperId: string, noteId: string, anchorId: string }) }),
    result: { type: ['object', 'null'] },
  },
  library_export_pdf_copy: {
    args: fields({ request: fields({ paperId: string, attachmentId: string, destination: string }) }), result: bool,
  },
  library_preview_attachment_change: {
    args: fields({ request: fields(pdfChange, ['paperId', 'action']) }),
    result: fields({ paperId: string, action: string, expectedUpdatedAt: count, previewVersion: string,
      before: pdfState, after: pdfState, affectedFiles: { type: 'array', items: record },
      affectedLocators: { type: 'array', items: record }, affectedJobs: { type: 'array', items: record },
      warnings: pdfStrings, blockedReasons: pdfStrings }),
  },
  library_commit_attachment_change: {
    args: fields({ request: fields({ ...pdfChange, expectedUpdatedAt: count, previewVersion: string, requestId: string },
      ['paperId', 'action', 'expectedUpdatedAt', 'previewVersion', 'requestId']) }),
    result: fields({ paperId: string, operationId: string, action: string, primaryAttachmentId: optionalString,
      sourceRevision: count, sourceStatus: string, attachments: { type: 'array', items: record },
      affectedAttachments: { type: 'array', items: record }, updatedAt: count, warnings: pdfStrings,
      deletedFile: bool, reviewCount: { type: ['integer', 'null'] }, indexStatus: string, rebuild: record },
    ['paperId', 'operationId', 'primaryAttachmentId', 'sourceRevision', 'attachments', 'updatedAt', 'warnings',
      'deletedFile', 'reviewCount', 'indexStatus']),
  },
  library_attachment_tool_summary: {
    args: fields({ paperId: string }),
    result: fields({ detachedCount: count, pendingReviewCount: count }),
  },
  library_list_attachment_history: {
    args: fields({
      request: fields({ paperId: string, detachedOnly: bool }, ['paperId']),
    }),
    result: { type: 'array', items: record },
  },
  library_reopen_historical_attachment: {
    args: fields({
      request: fields({ paperId: string, attachmentId: string, operationId: optionalString }, ['paperId', 'attachmentId']),
    }),
    result: record,
  },
  library_inspect_pdf_identity: {
    args: fields({ request: fields({ ...pdfPage, paperIds: pdfStrings, depth: { enum: ['quick', 'deep'] } }, ['paperIds']) }),
    result: fields({ total: count, nextCursor: { type: ['integer', 'null'] }, items: { type: 'array', items: record } }),
  },
  library_find_pdf_candidates: {
    args: fields({ request: fields({ ...pdfPage, paperId: string, directory: string, source: string }, ['paperId', 'directory']) }),
    result: fields({ total: count, nextCursor: { type: ['integer', 'null'] }, warnings: pdfStrings,
      candidates: { type: 'array', items: record }, directoryFingerprint: optionalString },
    ['total', 'nextCursor', 'warnings', 'candidates']),
  },
  library_query_external_pdf_candidates: {
    args: fields({
      request: fields({
        paperId: string,
        doi: optionalString,
        title: optionalString,
        sources: { type: 'array', items: { type: 'string', enum: ['doi', 'crossref', 'core'] }, minItems: 1 },
      }, ['sources']),
    }),
    result: fields({
      candidates: { type: 'array', items: record },
      errors: { type: 'array', items: record },
      queriedSources: { type: 'array', items: { type: 'string', enum: ['doi', 'crossref', 'core'] } },
      deduplicatedCount: count,
    }),
  },
  library_list_categories: { args: objectSchema() },
  library_list_citation_keys: { args: objectSchema() },
  library_list_paper_ids: { args: objectSchema({ request: record }) },
  library_list_papers: { args: objectSchema({ request: record }) },
  library_list_tags: { args: objectSchema() },
  library_move_category: { args: requestSchema({ categoryId: string, parentId: optionalString }, ['categoryId']) },
  library_query_papers: { args: objectSchema({ request: record }) },
  library_record_reading: { args: requestSchema({
    paperId: string, lastReadAt: { type: 'integer' }, attachmentId: string, sourceRevision: count,
  }, ['paperId', 'lastReadAt']) },
  library_relocate_attachment: { args: requestSchema({ attachmentId: string, newPath: string }) },
  library_remove_attachment: {
    args: objectSchema({
      request: objectSchema({ attachmentId: string, deleteFile: bool }, { required: ['attachmentId'], additionalProperties: true }),
    }, { required: ['request'] }),
  },
  library_reorder_papers: { args: requestSchema({ paperIds: stringArraySchema() }) },
  library_select_pdf_files: { args: objectSchema() },
  library_set_paper_categories: { args: requestSchema({ paperId: string, categoryIds: stringArraySchema() }) },
  library_set_rag_membership: { args: requestSchema({ paperIds: stringArraySchema(), enabled: bool }) },
  library_update_category: { args: requestSchema({ id: string, name: optionalString }, ['id']) },
  library_update_translated_pdf_languages: { args: requestSchema({ changes: { type: 'array', items: record } }) },
  library_extract_mineru_references: {
    args: fields({ paperId: string, force: bool }, ['paperId']),
    result: fields({ paperId: string, extractedCount: count, savedCount: count }),
  },
  library_list_missing_cited_papers: {
    args: objectSchema({ minCitations: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } }),
    result: fields({ items: { type: 'array', items: missingPaper } }),
  },
  library_find_duplicate_papers: {
    args: objectSchema({ titleThreshold: { type: 'number', minimum: 0, maximum: 1 } }),
    result: fields({ clusters: { type: 'array', items: cluster } }),
  },
  library_merge_duplicate_papers: {
    args: fields({ primaryPaperId: string, duplicatePaperIds: { ...stringArraySchema(), minItems: 1 }, deleteMergedFiles: bool },
      ['primaryPaperId', 'duplicatePaperIds']),
    result: fields({
      mergedPaperId: string, mergedCount: count, preservedAttachments: count, preservedNotes: count,
      preservedQaSessions: count, preservedRelations: count,
    }),
  },
  pdf_bookmarks_list: { args: fields({ paperId: string }), result: fields({ bookmarks: { type: 'array', items: bookmark } }) },
  pdf_bookmarks_upsert: {
    args: fields({ id: string, paperId: string, pageNumber, title: string, color: optionalString, note: optionalString },
      ['paperId', 'pageNumber', 'title']),
    result: fields({ bookmark }),
  },
  pdf_bookmarks_delete: { args: fields({ id: string }), result: fields({ deleted: bool }) },
  matrix_list: { args: objectSchema(), result: fields({ matrices: { type: 'array', items: matrix } }) },
  matrix_get: { args: fields({ id: string }), result: fields({ matrix, cells }) },
  matrix_create: {
    args: fields({ title: string, paperIds: { ...stringArraySchema(), minItems: 1 }, columns: { type: 'array', items: matrixColumn, minItems: 1 } }),
    result: fields({ matrix }),
  },
  matrix_delete: { args: fields({ id: string }), result: fields({ deleted: bool }) },
  matrix_update_cell: { args: fields(cellFields, cellKeys), result: fields({ cell }) },
  matrix_extract_cells: {
    args: fields({
      matrixId: string, paperIds: stringArraySchema(), columnIds: stringArraySchema(),
      concurrency: { type: 'integer', minimum: 1, maximum: 6 }, runId: string,
    }, ['matrixId']),
    result: fields({ runId: string, completed: count, failed: count, canceled: bool, cells }),
  },
  matrix_cancel_extraction: { args: fields({ runId: string }), result: fields({ canceled: bool }) },
  matrix_export: {
    args: fields({ matrixId: string, format: { enum: ['csv', 'markdown', 'latex-booktabs', 'synthesis-note'] }, noteTitle: string },
      ['matrixId', 'format']),
    result: fields({ format: string, content: string, noteId: optionalString }, ['format', 'content']),
  },
  list_directory_files: { args: fields({ directory: string, extensionFilter: optionalString }, ['directory']) },
  list_openai_compatible_models: { args: fields({ options: record }) },
  lookup_literature_metadata: { args: requestSchema() },
  mcp_get_client_config: { args: objectSchema() },
  mcp_preview_client_sync: {
    args: objectSchema({
      targets: { type: 'array', items: { type: ['string', 'object'] } },
      launchMode: { type: 'string', enum: ['standard', 'env-free'] },
      allowParallelWrite: bool,
      createMissing: bool,
    }),
    result: objectSchema(
      {
        ok: bool,
        items: { type: 'array', items: record },
      },
      { required: ['ok', 'items'], additionalProperties: true },
    ),
  },
  mcp_run_health_probe: {
    args: objectSchema({
      timeoutMs: { type: 'integer', minimum: 500, maximum: 30000 },
    }),
    result: objectSchema(
      {
        ok: bool,
        checkedAt: string,
        totalDurationMs: { type: 'number', minimum: 0 },
        probes: record,
        rows: { type: 'array', items: record },
      },
      { required: ['ok', 'checkedAt', 'totalDurationMs', 'probes', 'rows'], additionalProperties: true },
    ),
  },
  mcp_sync_client_configs: {
    args: objectSchema({
      targets: { type: 'array', items: { type: ['string', 'object'] } },
      launchMode: { type: 'string', enum: ['standard', 'env-free'] },
      allowParallelWrite: bool,
      createMissing: bool,
      expectedFingerprints: record,
    }),
    result: objectSchema(
      {
        ok: bool,
        updatedCount: count,
        skippedCount: count,
        failedCount: count,
        results: { type: 'array', items: record },
      },
      { required: ['ok', 'updatedCount', 'skippedCount', 'failedCount', 'results'], additionalProperties: true },
    ),
  },
  mcp_sync_bundled_skills: {
    args: objectSchema({
      targetDirs: stringArraySchema(),
      createMissingDir: bool,
    }),
    result: objectSchema(
      {
        ok: bool,
        updatedCount: count,
        skippedCount: count,
        failedCount: count,
        results: { type: 'array', items: record },
      },
      { required: ['ok', 'updatedCount', 'skippedCount', 'failedCount', 'results'], additionalProperties: true },
    ),
  },
  mcp_update_cli_path: {
    args: objectSchema(
      {
        action: { type: 'string', enum: ['add', 'remove', 'fix-shims', 'status'] },
        targetDir: optionalString,
        force: bool,
      },
      { required: ['action'] },
    ),
    result: objectSchema(
      {
        ok: bool,
        action: string,
        changed: bool,
        message: string,
        error: optionalString,
        cliStatus: record,
      },
      { required: ['ok', 'action', 'changed', 'message'], additionalProperties: true },
    ),
  },
  notes_backlinks: { args: fields({ noteId: string }) },
  notes_folder_create: { args: requestSchema({ name: string }) },
  notes_folder_delete: { args: fields({ id: string }) },
  notes_folder_rename: { args: fields({ id: string, name: string }) },
  notes_folders_list: { args: objectSchema() },
  notes_get: { args: fields({ id: string }) },
  notes_index_status: { args: objectSchema() },
  notes_list: { args: objectSchema({ request: record }) },
  notes_rebuild_index: { args: objectSchema() },
  notes_search: { args: objectSchema({ request: record }) },
  notes_tags: { args: objectSchema({ request: record }) },
  notes_vault_get_settings: { args: objectSchema() },
  notes_vault_sync_now: { args: objectSchema({ options: record }) },
  notes_vault_update_settings: { args: fields({ settings: record }) },
  path_authorization_status: { args: objectSchema() },
  path_exists: { args: fields({ path: string }) },
  path_list_approved_roots: { args: objectSchema(), result: fields({ roots: approvedRoots }) },
  path_revoke_approved_root: { args: fields({ path: string }), result: fields({ revoked: bool, roots: approvedRoots }) },
  paths_exist: { args: fields({ paths: stringArraySchema() }) },
  pdf_read_metadata_preview: { args: fields({ path: string }) },
  pdf_extract_text_pages: {
    args: objectSchema(
      {
        path: string,
        startPage: pageNumber,
        endPage: pageNumber,
        maxPages: pageNumber,
      },
      { required: ['path'] },
    ),
    result: fields({
      pageCount: count,
      startPage: pageNumber,
      endPage: count,
      hasMore: bool,
      pages: {
        type: 'array',
        items: fields({
          pageNumber,
          text: string,
          charCount: count,
        }),
      },
    }),
  },
  pdf_extract_outline: {
    args: fields({ path: string }),
    result: fields({
      pageCount: count,
      outline: { type: 'array', items: record },
    }),
  },
  pdf_health_probe: {
    args: objectSchema(
      {
        path: string,
        samplePages: { type: 'integer', minimum: 1, maximum: 20 },
      },
      { required: ['path'] },
    ),
    result: fields({
      pageCount: count,
      sampledPages: count,
      totalSampledChars: count,
      avgCharsPerPage: { type: 'number', minimum: 0 },
      emptySampledPages: count,
      fileSizeBytes: count,
      pages: {
        type: 'array',
        items: fields(
          {
            pageNumber,
            charCount: count,
            textPreview: string,
          },
          ['pageNumber', 'charCount'],
        ),
      },
    }),
  },
  prepare_mineru_cache_dir: { args: fields({ directory: string, previousDirectory: optionalString }, ['directory']) },
  prepare_mineru_reparse: { args: fields({ directory: string }) },
  prune_mineru_cache_orphans: { args: objectSchema({ rootDir: optionalString, dryRun: bool }) },
  qa_rewrite_query_openai_compatible: { args: fields({ options: record }) },
  ai_cancel_embedding: {
    args: objectSchema({ requestId: string }, { required: ['requestId'] }),
    result: objectSchema({ cancelled: bool }, { required: ['cancelled'] }),
  },
  ai_embed_texts: {
    args: objectSchema({
      requestId: optionalString,
      texts: { type: ['array', 'string'], items: { type: 'string' } },
      embedding: record,
      request: objectSchema(
        {
          requestId: optionalString,
          texts: { type: ['array', 'string'], items: { type: 'string' } },
          embedding: record,
        },
        { additionalProperties: true },
      ),
    }),
    result: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
  },
  rag_commit_staged_rebuild: { ragLock: 'index', args: requestSchema(ragSnapshot) },
  rag_compact_storage: { args: objectSchema() },
  rag_discard_staged_rebuild: { ragLock: 'cleanup', args: requestSchema(ragDocument, ['documentKey']) },
  rag_embed_chunks: { args: objectSchema({ request: objectSchema({ chunks, embedding: record, requestId: optionalString }, { additionalProperties: true }), requestId: optionalString }, { required: ['request'] }) },
  rag_fail_staged_rebuild: { ragLock: 'index', args: requestSchema(ragDocument, ['documentKey']) },
  rag_finalize_document_index: { ragLock: 'index', args: requestSchema(ragSnapshot) },
  rag_get_chunk_context: { args: requestSchema({ ...ragDocument, chunkId: string }) },
  rag_get_document_index_status: { args: requestSchema(ragDocument, ['documentKey']) },
  rag_list_index_statuses: { args: objectSchema() },
  rag_list_indexed_chunk_ids: { args: requestSchema(ragDocument, ['documentKey']) },
  rag_prepare_staged_rebuild: { ragLock: 'index', args: requestSchema(ragSnapshot) },
  rag_report_document_index_failure: { ragLock: 'index', args: requestSchema(ragSnapshot) },
  rag_stage_embedded_chunks: { ragLock: 'index', args: requestSchema({ ...ragDocument, chunks }) },
  rag_stage_reused_chunks: { ragLock: 'index', args: requestSchema({ ...ragDocument, chunks }) },
  rag_stamp_extractor_version: { ragLock: 'index', args: requestSchema(ragDocument, ['documentKey']) },
  rag_storage_stats: { args: objectSchema() },
  rag_test_embedding: { args: requestSchema({ embedding: record }, []) },
  rag_test_rerank_endpoint: {
    args: objectSchema({
      provider: optionalString,
      baseUrl: optionalString,
      apiKey: optionalString,
      model: optionalString,
      timeoutSeconds: { type: ['number', 'null'], minimum: 1, maximum: 120 },
      options: {
        ...objectSchema(
          {
            provider: optionalString,
            baseUrl: optionalString,
            apiKey: optionalString,
            model: optionalString,
            timeoutSeconds: { type: ['number', 'null'], minimum: 1, maximum: 120 },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
      request: {
        ...objectSchema(
          {
            provider: optionalString,
            baseUrl: optionalString,
            apiKey: optionalString,
            model: optionalString,
            timeoutSeconds: { type: ['number', 'null'], minimum: 1, maximum: 120 },
            rerank: { type: ['object', 'null'] },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        message: string,
        latencyMs: { type: 'number', minimum: 0 },
        provider: string,
        model: string,
        endpoint: optionalString,
        statusCode: { type: ['integer', 'null'] },
      },
      { required: ['ok', 'message', 'latencyMs', 'provider', 'model'], additionalProperties: true },
    ),
  },
  rag_rerank_chunks: {
    args: objectSchema({
      query: string,
      candidates: { type: 'array', items: record },
      topN: { type: ['integer', 'null'], minimum: 1, maximum: 50 },
      rerankConfig: { type: ['object', 'null'] },
      rerank: { type: ['object', 'null'] },
      llmFallbackConfig: { type: ['object', 'null'] },
      llmFallback: { type: ['object', 'null'] },
      timeoutMs: { type: ['integer', 'null'], minimum: 50, maximum: 120000 },
      options: {
        ...objectSchema(
          {
            query: string,
            candidates: { type: 'array', items: record },
            topN: { type: ['integer', 'null'], minimum: 1, maximum: 50 },
            rerankConfig: { type: ['object', 'null'] },
            rerank: { type: ['object', 'null'] },
            llmFallbackConfig: { type: ['object', 'null'] },
            llmFallback: { type: ['object', 'null'] },
            timeoutMs: { type: ['integer', 'null'], minimum: 50, maximum: 120000 },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
      request: {
        ...objectSchema(
          {
            query: string,
            candidates: { type: 'array', items: record },
            topN: { type: ['integer', 'null'], minimum: 1, maximum: 50 },
            rerankConfig: { type: ['object', 'null'] },
            rerank: { type: ['object', 'null'] },
            llmFallbackConfig: { type: ['object', 'null'] },
            llmFallback: { type: ['object', 'null'] },
            timeoutMs: { type: ['integer', 'null'], minimum: 50, maximum: 120000 },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        mode: { type: 'string', enum: ['http-api', 'llm-listwise', 'rrf-fallback'] },
        orderedIds: stringArraySchema(),
        items: { type: 'array', items: record },
        scores: record,
        latencyMs: { type: 'number', minimum: 0 },
        fallbackReason: optionalString,
      },
      {
        required: ['ok', 'mode', 'orderedIds', 'items', 'scores', 'latencyMs'],
        additionalProperties: true,
      },
    ),
  },
  rag_estimate_document_overview: {
    args: objectSchema({
      ...overviewDocument,
      granularity: overviewGranularity,
      modelKey: optionalString,
      overviewLowReasoning: bool,
      includeCompleted: bool,
      excludeRoles: stringArraySchema(),
      excludedDocumentKeys: stringArraySchema(),
      request: {
        ...objectSchema(
          {
            ...overviewDocument,
            granularity: overviewGranularity,
            modelKey: optionalString,
            overviewLowReasoning: bool,
            includeCompleted: bool,
            excludeRoles: stringArraySchema(),
            excludedDocumentKeys: stringArraySchema(),
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        documentKey: string,
        sourceType: string,
        docType: string,
        pageCount: count,
        totalNodes: count,
        chapterCount: count,
        leafCount: count,
        completedNodeCount: count,
        pendingNodeCount: count,
        estimatedInputTokens: count,
        estimatedOutputTokens: count,
        estimatedTotalTokens: count,
        estimatedCalls: count,
        modelKey: string,
        alreadyReady: bool,
      },
      {
        required: [
          'ok',
          'documentKey',
          'sourceType',
          'docType',
          'pageCount',
          'totalNodes',
          'chapterCount',
          'leafCount',
          'completedNodeCount',
          'pendingNodeCount',
          'estimatedInputTokens',
          'estimatedOutputTokens',
          'estimatedTotalTokens',
          'estimatedCalls',
          'modelKey',
          'alreadyReady',
        ],
        additionalProperties: true,
      },
    ),
  },
  rag_refresh_document_structure: {
    ragLock: 'index',
    args: objectSchema({
      ...refreshDocumentStructure,
      request: {
        ...objectSchema(refreshDocumentStructure, { required: ['documentKey'], additionalProperties: true }),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema({ status: string }, { required: ['status'], additionalProperties: true }),
  },
  rag_generate_document_overview: {
    args: objectSchema({
      requestId: optionalString,
      ...overviewDocument,
      expectedStructureFingerprint: optionalString,
      granularity: overviewGranularity,
      synthesisMode: overviewSynthesisMode,
      targetChapterIds: stringArraySchema(),
      overviewLowReasoning: bool,
      paperTitle: optionalString,
      llmConfig: { type: ['object', 'null'] },
      modelKey: optionalString,
      responseLanguage: optionalString,
      concurrency: { type: 'integer', minimum: 1, maximum: 32 },
      forceRegenerate: bool,
      excludeRoles: stringArraySchema(),
      excludedDocumentKeys: stringArraySchema(),
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000 },
      options: {
        ...objectSchema({}, { additionalProperties: true }),
        type: ['object', 'null'],
      },
      request: {
        ...objectSchema(
          {
            requestId: optionalString,
            ...overviewDocument,
            expectedStructureFingerprint: optionalString,
            granularity: overviewGranularity,
            synthesisMode: overviewSynthesisMode,
            targetChapterIds: stringArraySchema(),
            overviewLowReasoning: bool,
            paperTitle: optionalString,
            llmConfig: { type: ['object', 'null'] },
            modelKey: optionalString,
            responseLanguage: optionalString,
            concurrency: { type: 'integer', minimum: 1, maximum: 32 },
            forceRegenerate: bool,
            excludeRoles: stringArraySchema(),
            excludedDocumentKeys: stringArraySchema(),
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000 },
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        paused: bool,
        status: string,
        overviewStatus: string,
        requestId: string,
        documentKey: string,
        sourceType: string,
        docType: string,
        pageCount: count,
        totalNodes: count,
        completedNodeCount: count,
        skippedNodeCount: count,
        llmCallsUsed: count,
        tokensUsed: record,
      },
      {
        required: ['ok', 'paused', 'status', 'requestId', 'documentKey'],
        additionalProperties: true,
      },
    ),
  },
  rag_pause_document_overview: {
    args: objectSchema({
      requestId: optionalString,
      documentKey: optionalString,
      sourceType: optionalString,
      request: {
        ...objectSchema(
          {
            requestId: optionalString,
            documentKey: optionalString,
            sourceType: optionalString,
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        paused: bool,
        requestId: string,
        documentKey: optionalString,
      },
      { required: ['paused', 'requestId'], additionalProperties: true },
    ),
  },
  rag_get_document_overview: {
    args: objectSchema({
      documentKey: string,
      sourceType: optionalString,
      excludeRoles: stringArraySchema(),
      excludedDocumentKeys: stringArraySchema(),
      request: {
        ...objectSchema(
          {
            documentKey: string,
            sourceType: optionalString,
            excludeRoles: stringArraySchema(),
            excludedDocumentKeys: stringArraySchema(),
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        excluded: bool,
        documentKey: string,
        sourceType: string,
        docType: string,
        pageCount: count,
        status: string,
        overviewStatus: string,
        chapters: { type: 'array', items: record },
        nodes: { type: 'array', items: record },
        totalNodes: count,
        completedNodeCount: count,
      },
      {
        required: ['ok', 'documentKey', 'status', 'chapters', 'nodes'],
        additionalProperties: true,
      },
    ),
  },
  rag_export_overview_to_note: {
    args: objectSchema({
      paperId: optionalString,
      paperTitle: optionalString,
      documentKey: string,
      sourceType: optionalString,
      locale: optionalString,
      folderId: optionalString,
      tags: stringArraySchema(),
      scope: overviewExportScope,
      existingNoteId: optionalString,
      mode: overviewExportMode,
      excludedDocumentKeys: stringArraySchema(),
      request: {
        ...objectSchema(
          {
            paperId: optionalString,
            paperTitle: optionalString,
            documentKey: string,
            sourceType: optionalString,
            locale: optionalString,
            folderId: optionalString,
            tags: stringArraySchema(),
            scope: overviewExportScope,
            existingNoteId: optionalString,
            mode: overviewExportMode,
            excludedDocumentKeys: stringArraySchema(),
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        ok: bool,
        noteId: string,
        title: string,
        anchorCount: count,
        chapterCount: count,
      },
      {
        required: ['ok', 'noteId', 'title', 'anchorCount', 'chapterCount'],
        additionalProperties: true,
      },
    ),
  },
  rag_get_document_outline_tree: {
    args: objectSchema({
      documentKey: string,
      sourceType: optionalString,
      maxDepth: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
      parentNodeId: optionalString,
      offset: count,
      limit: { type: 'integer', minimum: 1, maximum: 500 },
      query: optionalString,
      excludedDocumentKeys: stringArraySchema(),
      request: {
        ...objectSchema(
          {
            documentKey: string,
            sourceType: optionalString,
            maxDepth: { type: ['integer', 'null'], minimum: 1, maximum: 10 },
            parentNodeId: optionalString,
            offset: count,
            limit: { type: 'integer', minimum: 1, maximum: 500 },
            query: optionalString,
            excludedDocumentKeys: stringArraySchema(),
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        nodes: { type: 'array', items: record },
        totalCount: count,
        hasMore: bool,
      },
      { required: ['nodes', 'totalCount', 'hasMore'], additionalProperties: true },
    ),
  },
  rag_set_long_doc_override: {
    args: objectSchema({
      documentKey: string,
      sourceType: optionalString,
      override: { type: ['boolean', 'string', 'null'] },
      request: {
        ...objectSchema(
          {
            documentKey: string,
            sourceType: optionalString,
            override: { type: ['boolean', 'string', 'null'] },
          },
          { required: ['documentKey'], additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: record,
  },
  read_binary_file_base64: { args: fields({ path: string }) },
  read_mineru_asset_base64: { args: fields({ cacheDir: string, assetPath: string }) },
  read_mineru_repair_patch: { args: fields({ directory: string, pdfPath: optionalString }, ['directory']) },
  read_parse_edits: { args: fields({ parsePath: string }) },
  read_text_file: { args: fields({ path: string }) },
  read_text_file_if_exists: { args: fields({ path: string }) },
  repair_mineru_cache_images: { args: fields({ directory: string }) },
  retainpdf_get_stage_actions: { args: fields({ paperId: string }) },
  retainpdf_get_status: { args: objectSchema() },
  retainpdf_get_translation: { args: fields({ paperId: string }) },
  select_attachment_files: { args: fields({ kind: string }) },
  select_directory: { args: objectSchema({ title: string, approveRead: bool, approveWrite: bool }) },
  select_json_file: { args: objectSchema() },
  select_pdf_file: { args: objectSchema() },
  select_save_file_path: { args: objectSchema({ suggestedFileName: string, initialDirectory: optionalString, filterName: string, extensions: stringArraySchema() }) },
  select_save_pdf_path: { args: objectSchema({ suggestedFileName: string, initialDirectory: optionalString }) },
  summarize_document_openai_compatible: { args: fields({ options: record }) },
  test_openai_compatible_chat: { args: fields({ options: record }) },
  app_settings_get: {
    args: objectSchema(),
    result: { type: 'object' },
  },
  app_settings_get_secrets: {
    args: objectSchema(),
    result: { type: 'object' },
  },
  app_settings_patch: {
    args: objectSchema(
      {
        patch: { type: 'object', description: '键值 patch，由设置契约校验具体键' },
        zoteroLocalDataDir: optionalString,
        expectedRevision: { type: 'integer', minimum: 0 },
      },
      { required: ['patch'] },
    ),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
        revision: { type: 'integer' },
        code: { type: 'string' },
      },
      { required: ['ok'], additionalProperties: true },
    ),
  },
  app_settings_patch_secrets: {
    args: objectSchema(
      {
        patch: { type: 'object' },
        expectedRevision: { type: 'integer', minimum: 0 },
      },
      { required: ['patch'] },
    ),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
        revision: { type: 'integer' },
        code: { type: 'string' },
      },
      { required: ['ok'], additionalProperties: true },
    ),
  },
  app_settings_migrate_legacy: {
    args: objectSchema({
      settings: { type: ['object', 'null'] },
      secrets: { type: ['object', 'null'] },
      noteCitationStyle: optionalString,
      zoteroLocalDataDir: optionalString,
    }),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
        revision: { type: 'integer' },
        code: { type: 'string' },
      },
      { required: ['ok'], additionalProperties: true },
    ),
  },
  library_update_settings: {
    args: objectSchema({ settings: { type: 'object' } }, { required: ['settings'] }),
    result: { type: 'object' },
  },
  library_add_attachment: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperId: { type: 'string' },
            sourcePath: { type: 'string' },
            kind: optionalString,
            language: optionalString,
            variant: optionalString,
            replaceExisting: { type: 'boolean' },
            replaceAttachmentId: optionalString,
            deleteReplacedFile: { type: 'boolean' },
          },
          { required: ['paperId', 'sourcePath'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  library_validate_pdf_naming_config: {
    args: objectSchema({
      request: {
        ...objectSchema(
          {
            config: { type: ['object', 'null'] },
            samplePaperId: { type: ['string', 'null'] },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        valid: { type: 'boolean' },
        errors: { type: 'array', items: { type: 'object' } },
        warnings: { type: 'array', items: { type: 'string' } },
        samples: { type: ['object', 'null'] },
      },
      { required: ['valid', 'errors', 'warnings'], additionalProperties: true },
    ),
  },
  library_plan_pdf_asset_names: {
    args: objectSchema({
      request: {
        ...objectSchema({}, { additionalProperties: true }),
        type: ['object', 'null'],
      },
    }),
    result: objectSchema(
      {
        planHash: { type: 'string' },
        operations: { type: 'array', items: { type: 'object' } },
        summary: { type: 'object' },
      },
      { required: ['planHash', 'operations'], additionalProperties: true },
    ),
  },
  library_apply_pdf_asset_names: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            planHash: { type: 'string' },
            attachmentIds: stringArraySchema(),
            scope: { type: ['object', 'null'] },
            overrideConfig: { type: ['object', 'null'] },
          },
          { required: ['planHash'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        operationId: { type: 'string' },
        status: { type: 'string', enum: ['completed', 'partial', 'failed', 'noop'] },
        renamedCount: { type: 'integer', minimum: 0 },
        skippedCount: { type: 'integer', minimum: 0 },
        failedCount: { type: 'integer', minimum: 0 },
        pathMap: { type: 'object' },
        updatedPapers: { type: 'array', items: { type: 'object' } },
        items: { type: 'array', items: { type: 'object' } },
      },
      {
        required: [
          'operationId',
          'status',
          'renamedCount',
          'skippedCount',
          'failedCount',
          'pathMap',
          'updatedPapers',
          'items',
        ],
        additionalProperties: true,
      },
    ),
  },
  library_rollback_pdf_asset_operation: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            operationId: { type: 'string' },
          },
          { required: ['operationId'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        operationId: { type: 'string' },
        status: { type: 'string', enum: ['rolled-back', 'partial', 'failed'] },
        rolledBackCount: { type: 'integer', minimum: 0 },
        conflictCount: { type: 'integer', minimum: 0 },
        failedCount: { type: 'integer', minimum: 0 },
        pathMap: { type: 'object' },
        updatedPapers: { type: 'array', items: { type: 'object' } },
        items: { type: 'array', items: { type: 'object' } },
      },
      {
        required: [
          'operationId',
          'status',
          'rolledBackCount',
          'conflictCount',
          'failedCount',
          'pathMap',
          'updatedPapers',
          'items',
        ],
        additionalProperties: true,
      },
    ),
  },
  library_list_pdf_asset_operations: {
    args: objectSchema({
      request: {
        ...objectSchema(
          {
            limit: { type: 'integer', minimum: 1, maximum: 500 },
            activeOnly: { type: 'boolean' },
          },
          { additionalProperties: true },
        ),
        type: ['object', 'null'],
      },
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  library_import_pdfs: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paths: stringArraySchema(),
            targetCategoryId: optionalString,
            importMode: optionalString,
            source: { type: ['string', 'null'], enum: ['local', 'zotero', null] },
            ragEnabled: { type: ['boolean', 'null'] },
            metadata: { type: ['object', 'null'] },
          },
          { required: ['paths'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  library_set_category_rag_membership: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            categoryId: { type: 'string' },
            enabled: { type: 'boolean' },
          },
          { required: ['categoryId', 'enabled'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        categoryId: { type: 'string' },
        enabled: { type: 'boolean' },
        totalPapers: { type: 'integer', minimum: 0 },
        updatedCount: { type: 'integer', minimum: 0 },
        sharedPaperCount: { type: 'integer', minimum: 0 },
      },
      { required: ['categoryId', 'enabled', 'totalPapers', 'updatedCount', 'sharedPaperCount'], additionalProperties: true },
    ),
  },
  library_clear_paper_rag_index: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperId: { type: 'string' },
          },
          { required: ['paperId'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        paperId: { type: 'string' },
        removed: { type: 'boolean' },
      },
      { required: ['paperId', 'removed'] },
    ),
  },
  library_update_paper: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperId: { type: 'string' },
            expectedUpdatedAt: { type: 'integer', minimum: 0 },
            expectedCategoryIds: stringArraySchema(),
            categoryIds: stringArraySchema(),
            title: optionalString,
            titleZh: optionalString,
            year: optionalString,
            publication: optionalString,
            doi: optionalString,
            url: optionalString,
            abstractText: optionalString,
            itemType: optionalString,
            publisher: optionalString,
            institution: optionalString,
            reportNumber: optionalString,
            volume: optionalString,
            issue: optionalString,
            pages: optionalString,
            isbn: optionalString,
            issn: optionalString,
            language: optionalString,
            citationKey: optionalString,
            tier: optionalString,
            userNote: optionalString,
            aiSummary: optionalString,
            citation: optionalString,
            keywords: { type: ['array', 'null'], items: { type: 'string' } },
            tags: { type: ['array', 'null'], items: { type: 'string' } },
            authors: { type: ['array', 'null'], items: { type: 'string' } },
            authorDetails: { type: ['array', 'null'], items: { type: 'object' } },
            isFavorite: { type: ['boolean', 'null'] },
          },
          { required: ['paperId'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  library_list_saved_views: {
    args: objectSchema(),
    result: { type: 'array', items: { type: 'object' } },
  },
  library_create_saved_view: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            name: { type: 'string' },
            filterJson: { type: 'string' },
            filters: { type: 'object' },
            sortBy: optionalString,
            sortDirection: optionalString,
            pinned: { type: 'boolean' },
            sortOrder: { type: 'integer' },
          },
          { required: ['name'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  library_update_saved_view: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            id: { type: 'string' },
            name: { type: 'string' },
            filterJson: { type: 'string' },
            filters: { type: 'object' },
            sortBy: optionalString,
            sortDirection: optionalString,
            pinned: { type: 'boolean' },
            sortOrder: { type: 'integer' },
          },
          { required: ['id'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  library_delete_saved_view: {
    args: objectSchema({ viewId: { type: 'string' } }, { required: ['viewId'] }),
    result: objectSchema({ deleted: { type: 'boolean' } }, { required: ['deleted'] }),
  },
  library_cancel_backfill_author_affiliations: {
    args: objectSchema(),
    result: objectSchema({ ok: bool, cancelled: bool }, { required: ['ok', 'cancelled'] }),
  },
  library_backfill_author_affiliations: {
    args: objectSchema({
      paperIds: stringArraySchema(),
      force: { type: 'boolean' },
    }),
    result: { type: 'object' },
  },
  library_list_author_aliases: {
    args: objectSchema(),
    result: { type: 'array', items: { type: 'object' } },
  },
  library_upsert_author_alias: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            aliasKey: { type: 'string' },
            aliasName: { type: 'string' },
            canonicalKey: { type: 'string' },
            canonicalName: { type: 'string' },
            canonicalOrcid: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  library_delete_author_alias: {
    args: objectSchema({ aliasKey: { type: 'string' } }, { required: ['aliasKey'] }),
    result: objectSchema({ deleted: { type: 'boolean' } }, { required: ['deleted'] }),
  },
  library_find_author_variant_candidates: {
    args: objectSchema({
      limit: { type: 'integer', minimum: 1, maximum: 100 },
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  notes_update: {
    args: objectSchema(
      {
        id: { type: 'string' },
        patch: { type: 'object' },
        expectedUpdatedAt: { type: 'integer', minimum: 0 },
      },
      { required: ['id', 'patch'] },
    ),
    result: { type: 'object' },
  },
  notes_distill_excerpt_openai_compatible: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
        options: objectSchema(
          {
            requestId: { type: 'string' },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'object' },
  },
  notes_distill_cancel: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
      },
      { required: ['requestId'] },
    ),
    result: { type: 'boolean' },
  },
  reparse_block_cancel: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
      },
      { required: ['requestId'] },
    ),
    result: { type: 'boolean' },
  },
  capture_system_screenshot_cancel: {
    args: objectSchema(),
    result: { type: 'boolean' },
  },
  delete_text_file: {
    args: objectSchema(
      {
        path: { type: 'string' },
      },
      { required: ['path'] },
    ),
    result: { type: 'boolean' },
  },
  backup_import_inspect: {
    args: objectSchema(
      {
        packagePath: { type: 'string' },
        password: { type: 'string' },
      },
      { required: ['packagePath', 'password'] },
    ),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
        warnings: { type: 'array' },
      },
      { required: ['ok'], additionalProperties: true },
    ),
  },
  backup_import_stage: {
    args: objectSchema(
      {
        packagePath: { type: 'string' },
        password: { type: 'string' },
        options: objectSchema({ skipRag: bool, skipMineruImages: bool }),
        skipRag: bool,
        skipMineruImages: bool,
        targets: objectSchema(
          {
            libraryStorageDir: { type: 'string' },
            translatedPdfDir: optionalString,
            notesVaultDir: optionalString,
          },
          { required: ['libraryStorageDir'], additionalProperties: true },
        ),
        currentRendererState: { type: 'object' },
      },
      { required: ['packagePath', 'password', 'targets'] },
    ),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
        restoreId: { type: 'string' },
        restartRequired: { type: 'boolean' },
      },
      { required: ['ok', 'restoreId'], additionalProperties: true },
    ),
  },
  rag_retrieve_document_chunks: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            documentKey: { type: 'string' },
            documentKeys: stringArraySchema(),
            sourceType: {
              type: ['string', 'null'],
              enum: ['mineru-markdown', 'pdf-text', 'note', null],
            },
            embeddingModelKey: { type: 'string' },
            sourceSignature: { type: 'string' },
            excludedDocumentKeys: stringArraySchema(),
            queryEmbedding: { type: 'array', items: { type: 'number' } },
            queryText: { type: 'string' },
            topK: { type: 'integer', minimum: 1, maximum: 200 },
            includeDiagnostics: { type: 'boolean' },
            includeIndexCoverage: { type: 'boolean' },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: ['array', 'object'] },
  },
  rag_index_document: {
    ragLock: 'index',
    args: objectSchema(
      {
        request: objectSchema(
          {
            documentKey: { type: 'string' },
            title: { type: 'string' },
            sourceType: {
              type: 'string',
              enum: ['mineru-markdown', 'pdf-text', 'note'],
            },
            sourceSignature: { type: 'string' },
            embeddingModelKey: { type: 'string' },
            totalChunkCount: { type: 'integer', minimum: 0 },
            generationId: { type: 'string' },
            chunks: {
              type: 'array',
              items: objectSchema(
                {
                  chunkId: { type: 'string' },
                  chunkIndex: { type: 'integer', minimum: 0 },
                  pageIndex: { type: ['integer', 'null'] },
                  text: { type: 'string' },
                  embedding: { type: 'array', items: { type: 'number' } },
                },
                { required: ['chunkId', 'text'], additionalProperties: true },
              ),
            },
          },
          {
            required: ['documentKey', 'sourceType', 'sourceSignature', 'embeddingModelKey', 'chunks'],
            additionalProperties: true,
          },
        ),
      },
      { required: ['request'] },
    ),
  },
  rag_index_document_lexical: {
    ragLock: 'index',
    args: objectSchema(
      {
        request: objectSchema(
          {
            documentKey: { type: 'string' },
            title: { type: 'string' },
            sourceType: {
              type: 'string',
              enum: ['mineru-markdown', 'pdf-text', 'note'],
            },
            sourceSignature: { type: 'string' },
            embeddingModelKey: { type: 'string' },
            totalChunkCount: { type: 'integer', minimum: 0 },
            generationId: { type: 'string' },
            chunks: {
              type: 'array',
              items: objectSchema(
                {
                  chunkId: { type: 'string' },
                  chunkIndex: { type: 'integer', minimum: 0 },
                  pageIndex: { type: ['integer', 'null'] },
                  text: { type: 'string' },
                  embeddingText: { type: 'string' },
                  contentHash: optionalString,
                },
                { required: ['chunkId', 'text'], additionalProperties: true },
              ),
            },
          },
          {
            required: ['documentKey', 'sourceType', 'sourceSignature', 'embeddingModelKey', 'chunks'],
            additionalProperties: true,
          },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        status: { type: 'string', enum: ['pending', 'ready', 'failed'] },
        lexicalReadyAt: { type: 'integer', minimum: 0 },
        totalChunkCount: count,
        indexedChunkCount: count,
        reusedChunkIds: stringArraySchema(),
        pendingChunkIds: stringArraySchema(),
      },
      {
        required: ['status', 'lexicalReadyAt', 'totalChunkCount', 'indexedChunkCount', 'reusedChunkIds', 'pendingChunkIds'],
        additionalProperties: true,
      },
    ),
  },
  rag_attach_chunk_vectors: {
    ragLock: 'index',
    args: objectSchema(
      {
        request: objectSchema(
          {
            documentKey: { type: 'string' },
            sourceType: {
              type: 'string',
              enum: ['mineru-markdown', 'pdf-text', 'note'],
            },
            sourceSignature: { type: 'string' },
            embeddingModelKey: { type: 'string' },
            totalChunkCount: { type: 'integer', minimum: 0 },
            deferDocumentVectorRebuild: { type: 'boolean' },
            chunks: {
              type: 'array',
              items: objectSchema(
                {
                  chunkId: { type: 'string' },
                  embedding: { type: 'array', items: { type: 'number' } },
                  contentHash: optionalString,
                },
                { required: ['chunkId', 'embedding'], additionalProperties: true },
              ),
            },
          },
          {
            required: ['documentKey', 'sourceType', 'chunks'],
            additionalProperties: true,
          },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        status: { type: 'string', enum: ['pending', 'ready', 'failed'] },
        lexicalReadyAt: { type: ['integer', 'null'] },
        totalChunkCount: count,
        chunkCount: count,
        indexedChunkCount: count,
        embeddingDimension: count,
        attachedChunkIds: stringArraySchema(),
        missingChunkIds: stringArraySchema(),
      },
      { required: ['status', 'attachedChunkIds', 'missingChunkIds'], additionalProperties: true },
    ),
  },
  rag_embed_text: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            text: { type: 'string' },
            embedding: { type: 'object' },
            requestId: optionalString,
          },
          { required: ['text', 'embedding'], additionalProperties: true },
        ),
        requestId: optionalString,
      },
      { required: ['request'] },
    ),
    result: { type: 'array', items: { type: 'number' } },
  },
  qa_sessions_list: {
    args: objectSchema({
      scopeType: { type: 'string', enum: ['paper', 'global', 'all'] },
      workspaceId: optionalString,
      includeMessages: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
      offset: { type: 'integer', minimum: 0 },
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  qa_sessions_get: {
    args: objectSchema(
      {
        sessionId: { type: 'string' },
      },
      { required: ['sessionId'] },
    ),
    result: { type: ['object', 'null'] },
  },
  qa_sessions_upsert: {
    args: objectSchema(
      {
        session: objectSchema(
          {
            id: { type: 'string' },
            scopeType: { type: ['string', 'null'], enum: ['paper', 'global', null] },
            workspaceId: optionalString,
            title: { type: 'string' },
            ragScopeMode: { type: ['string', 'null'], enum: ['current', 'selected', 'library', null] },
            ragScopePaperIds: stringArraySchema(),
            presetId: optionalString,
            createdAt: { type: 'number' },
            updatedAt: { type: 'number' },
            messages: { type: 'array', items: { type: 'object' } },
          },
          { required: ['id'], additionalProperties: true },
        ),
        pruneRemovedMessages: { type: 'boolean' },
      },
      { required: ['session'] },
    ),
    result: { type: ['object', 'null'] },
  },
  qa_sessions_rename: {
    args: objectSchema(
      {
        sessionId: { type: 'string' },
        title: { type: 'string' },
      },
      { required: ['sessionId', 'title'] },
    ),
    result: { type: ['object', 'null'] },
  },
  qa_sessions_delete: {
    args: objectSchema(
      {
        sessionId: { type: 'string' },
      },
      { required: ['sessionId'] },
    ),
    result: objectSchema(
      {
        deleted: { type: 'boolean' },
      },
      { required: ['deleted'] },
    ),
  },
  qa_sessions_search: {
    args: objectSchema(
      {
        query: { type: 'string' },
        scopeType: { type: 'string', enum: ['paper', 'global', 'all'] },
        workspaceId: optionalString,
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      { required: ['query'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  qa_sessions_import_batch: {
    args: objectSchema(
      {
        sessions: { type: 'array', items: { type: 'object' } },
        conflictStrategy: { type: 'string', enum: ['keep-newer', 'skip-existing', 'overwrite'] },
      },
      { required: ['sessions'] },
    ),
    result: objectSchema(
      {
        importedCount: { type: 'integer', minimum: 0 },
        updatedCount: { type: 'integer', minimum: 0 },
        skippedCount: { type: 'integer', minimum: 0 },
        messageCount: { type: 'integer', minimum: 0 },
      },
      { required: ['importedCount', 'updatedCount', 'skippedCount', 'messageCount'] },
    ),
  },
  zotero_lookup_key: {
    args: objectSchema(
      {
        apiKey: { type: 'string' },
      },
      { required: ['apiKey'] },
    ),
    result: { type: 'object' },
  },
  zotero_list_library_items: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            apiKey: { type: 'string' },
            userId: { type: 'string' },
            limit: { type: 'integer', minimum: 1 },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  zotero_download_attachment_pdf: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            apiKey: { type: 'string' },
            userId: { type: 'string' },
            attachmentKey: { type: 'string' },
            filename: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'object' },
  },
  zotero_detect_local_data_dir: {
    args: objectSchema(),
    result: optionalString,
  },
  zotero_select_local_data_dir: {
    args: objectSchema(),
    result: optionalString,
  },
  zotero_list_local_collections: {
    args: objectSchema({
      options: objectSchema(
        {
          dataDir: optionalString,
        },
        { additionalProperties: true },
      ),
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  zotero_list_local_library_items: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            dataDir: optionalString,
            limit: { type: 'integer', minimum: 1 },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  zotero_list_local_collection_items: {
    args: objectSchema({
      options: objectSchema(
        {
          dataDir: optionalString,
          collectionKey: optionalString,
          collectionId: optionalString,
          limit: { type: 'integer', minimum: 1 },
        },
        { additionalProperties: true },
      ),
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  zotero_list_related_notes: {
    args: objectSchema({
      options: objectSchema(
        {
          dataDir: optionalString,
          itemKey: optionalString,
        },
        { additionalProperties: true },
      ),
    }),
    result: { type: 'array', items: { type: 'object' } },
  },
  zotero_load_local_sync_snapshot: {
    args: objectSchema({
      options: objectSchema(
        {
          dataDir: optionalString,
          collectionKey: optionalString,
          itemKeys: stringArraySchema(),
          includeCollections: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1 },
        },
        { additionalProperties: true },
      ),
    }),
    result: objectSchema(
      {
        candidates: { type: 'array', items: { type: 'object' } },
        allItems: { type: 'array', items: { type: 'object' } },
        collections: { type: 'array', items: { type: 'object' } },
        collectionKeysByItemKey: { type: 'object' },
        itemsByCollectionKey: { type: 'object' },
        unfiledItems: { type: 'array', items: { type: 'object' } },
        snapshotsCreated: { type: 'integer', minimum: 0 },
      },
      {
        required: [
          'candidates',
          'allItems',
          'collections',
          'collectionKeysByItemKey',
          'itemsByCollectionKey',
          'unfiledItems',
          'snapshotsCreated',
        ],
        additionalProperties: true,
      },
    ),
  },
  write_text_file: {
    args: objectSchema(
      {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      { required: ['path', 'content'] },
    ),
  },
  write_binary_file_base64: {
    args: objectSchema(
      {
        path: { type: 'string' },
        contentBase64: { type: 'string' },
      },
      { required: ['path', 'contentBase64'] },
    ),
  },
  write_parse_edits: {
    args: objectSchema(
      {
        parsePath: { type: 'string' },
        blocks: { type: 'object' },
      },
      { required: ['parsePath', 'blocks'] },
    ),
    result: objectSchema(
      {
        saved: { type: 'boolean' },
        count: { type: 'integer', minimum: 0 },
      },
      { required: ['saved', 'count'], additionalProperties: true },
    ),
  },
  write_mineru_repair_patch: {
    args: objectSchema(
      {
        directory: { type: 'string' },
        patch: { type: 'object' },
      },
      { required: ['directory', 'patch'] },
    ),
    result: objectSchema(
      {
        saved: { type: 'boolean' },
        path: { type: 'string' },
      },
      { required: ['saved', 'path'], additionalProperties: true },
    ),
  },
  download_remote_file_to_path: {
    args: objectSchema(
      {
        url: { type: 'string' },
        path: { type: 'string' },
        headers: { type: ['object', 'null'] },
      },
      { required: ['url', 'path'] },
    ),
  },
  open_external_url: {
    args: objectSchema(
      {
        url: { type: 'string' },
      },
      { required: ['url'] },
    ),
  },
  reveal_path: {
    args: objectSchema(
      {
        path: { type: 'string' },
      },
      { required: ['path'] },
    ),
    result: objectSchema(
      {
        ok: { type: 'boolean' },
      },
      { required: ['ok'], additionalProperties: true },
    ),
  },
  backup_export_estimate: {
    args: objectSchema({
      options: exportOptions,
      rendererState: { type: ['object', 'null'] },
    }),
    result: { type: 'object' },
  },
  backup_export_start: {
    args: objectSchema(
      {
        destinationPath: { type: 'string' },
        password: { type: 'string' },
        options: exportOptions,
        rendererState: { type: ['object', 'null'] },
      },
      { required: ['destinationPath', 'password'] },
    ),
    result: { type: 'object' },
  },
  backup_export_cancel: {
    args: objectSchema(),
    result: objectSchema({ cancelled: { type: 'boolean' } }, { required: ['cancelled'] }),
  },
  backup_rollback_prepare: {
    args: objectSchema(
      {
        oldDataDir: { type: 'string' },
        currentRendererState: { type: ['object', 'null'] },
      },
      { required: ['oldDataDir'] },
    ),
    result: { type: 'object' },
  },
  backup_delete_old_data: {
    args: objectSchema(
      {
        path: { type: 'string' },
      },
      { required: ['path'] },
    ),
    result: { type: 'object' },
  },
  backup_open_path: {
    args: objectSchema(
      {
        path: { type: 'string' },
      },
      { required: ['path'] },
    ),
    result: objectSchema({ ok: { type: 'boolean' } }, { required: ['ok'] }),
  },
  retainpdf_start_translation: {
    args: objectSchema(
      {
        paperId: { type: 'string' },
      },
      { required: ['paperId'] },
    ),
    result: { type: 'object' },
  },
  retainpdf_cancel_translation: {
    args: objectSchema(
      {
        paperId: { type: 'string' },
      },
      { required: ['paperId'] },
    ),
    result: { type: 'object' },
  },
  retainpdf_retry_stage: {
    args: objectSchema(
      {
        paperId: { type: 'string' },
        stage: { type: 'string', enum: ['ocr', 'translation', 'render'] },
        createNewJob: { type: 'boolean' },
        forceFullReprocess: { type: 'boolean' },
        allowPartialExport: { type: 'boolean' },
      },
      { required: ['paperId'], additionalProperties: true },
    ),
    result: { type: 'object' },
  },
  retainpdf_download_side_by_side: {
    args: objectSchema(
      {
        paperId: { type: 'string' },
      },
      { required: ['paperId'] },
    ),
    result: { type: 'object' },
  },
  cancel_mineru_cloud_parse: {
    args: objectSchema({ requestId: string }, { required: ['requestId'] }),
    result: objectSchema(
      {
        ok: bool,
        cancelled: bool,
        requestId: string,
      },
      { required: ['ok', 'cancelled', 'requestId'] },
    ),
  },
  run_mineru_cloud_parse: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            pdfPath: { type: 'string' },
            requestId: optionalString,
            apiToken: optionalString,
            apiTokens: { type: ['array', 'null'], items: { type: 'string' } },
            apiBaseUrl: optionalString,
            extractDir: optionalString,
            language: optionalString,
            modelVersion: optionalString,
            enableFormula: { type: 'boolean' },
            enableTable: { type: 'boolean' },
            isOcr: { type: 'boolean' },
            timeoutSecs: { type: 'number', minimum: 1 },
            pollIntervalSecs: { type: 'number', minimum: 0 },
          },
          { required: ['pdfPath'], additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'object' },
  },
  reparse_block_openai_compatible: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
        options: objectSchema(
          {
            baseUrl: { type: 'string' },
            apiKey: { type: 'string' },
            model: { type: 'string' },
            text: optionalString,
            blockType: optionalString,
            imageDataUrl: optionalString,
            customPrompt: optionalString,
            reasoningEffort: optionalString,
            maxRetries: { type: 'integer', minimum: 0 },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'string' },
  },
  ask_document_openai_compatible: {
    args: objectSchema(
      {
        options: objectSchema({}, { additionalProperties: true }),
      },
      { required: ['options'] },
    ),
    result: { type: 'string' },
  },
  ask_document_openai_compatible_stream: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
        options: objectSchema(
          {
            question: { type: 'string' },
            baseUrl: { type: 'string' },
            apiKey: { type: 'string' },
            model: { type: 'string' },
          },
          { additionalProperties: true },
        ),
      },
      { required: ['requestId', 'options'] },
    ),
  },
  ask_document_openai_compatible_stream_cancel: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
      },
      { required: ['requestId'] },
    ),
    result: { type: 'boolean' },
  },
  translate_blocks_microsoft_free: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            requestId: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  translate_blocks_openai_compatible: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            requestId: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  translate_text_microsoft_free: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            requestId: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['options'] },
    ),
    result: { type: 'string' },
  },
  translate_text_openai_compatible: {
    args: objectSchema(
      {
        options: objectSchema({}, { additionalProperties: true }),
      },
      { required: ['options'] },
    ),
    result: { type: 'string' },
  },
  translate_cancel: {
    args: objectSchema(
      {
        requestId: { type: 'string' },
      },
      { required: ['requestId'] },
    ),
    result: { type: 'boolean' },
  },
  library_delete_paper: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperId: { type: 'string' },
            deleteFiles: { type: 'boolean' },
            expectedUpdatedAt: { type: 'integer', minimum: 0 },
          },
          { required: ['paperId'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
  },
  library_batch_delete_papers: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperIds: stringArraySchema(),
            deleteFiles: { type: 'boolean' },
          },
          { required: ['paperIds'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        deleted: { type: 'integer', minimum: 0 },
        ragFailures: { type: 'array' },
        fileFailures: { type: 'array' },
      },
      { required: ['deleted'], additionalProperties: true },
    ),
  },
  library_batch_update_papers: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperIds: stringArraySchema(),
            isFavorite: { type: ['boolean', 'null'] },
            addCategoryId: optionalString,
            removeCategoryId: optionalString,
            tier: optionalString,
          },
          { required: ['paperIds'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: objectSchema(
      {
        papers: { type: 'array', items: { type: 'object' } },
        updated: { type: 'integer', minimum: 0 },
      },
      { required: ['papers', 'updated'], additionalProperties: true },
    ),
  },
  notes_create: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            paperId: optionalString,
            type: optionalString,
            pageKind: optionalString,
            title: optionalString,
            content: optionalString,
            contentText: optionalString,
          },
          { additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  notes_export_note: {
    args: noteExportSchema('noteId'),
    result: objectSchema({ files: stringArraySchema() }, { required: ['files'] }),
  },
  notes_export_folder: {
    args: noteExportSchema('folderId'),
    result: objectSchema({ files: stringArraySchema() }, { required: ['files'] }),
  },
  notes_list_unlinked_mentions: {
    args: objectSchema({ noteId: { type: 'string' } }, { required: ['noteId'] }),
    result: {
      type: 'array',
      items: objectSchema({
        id: { type: 'string' }, title: { type: 'string' }, updatedAt: { type: 'number' },
        snippet: { type: 'string' }, matched: { type: 'string' },
        indices: { type: 'array', items: { type: 'integer', minimum: 0 } },
        offset: { type: 'integer', minimum: 0 }, nodeCount: { type: 'integer', minimum: 1 },
      }, { required: ['id', 'title', 'updatedAt', 'snippet', 'matched', 'indices', 'offset', 'nodeCount'] }),
    },
  },
  notes_delete: {
    args: objectSchema(
      {
        id: { type: 'string' },
      },
      { required: ['id'] },
    ),
  },
  notes_list_trash: {
    args: objectSchema(
      {
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
      },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  notes_restore: {
    args: objectSchema(
      {
        id: { type: 'string' },
      },
      { required: ['id'] },
    ),
    result: { type: 'object' },
  },
  notes_purge: {
    args: objectSchema(
      {
        id: { type: 'string' },
      },
      { required: ['id'] },
    ),
    result: objectSchema({ purged: { type: 'boolean' } }, { required: ['purged'] }),
  },
  notes_empty_trash: {
    args: objectSchema(
      {
        olderThanDays: { type: ['number', 'null'], minimum: 0 },
      },
    ),
    result: objectSchema({ purgedCount: { type: 'integer', minimum: 0 } }, { required: ['purgedCount'] }),
  },
  notes_list_revisions: {
    args: objectSchema(
      {
        noteId: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      { required: ['noteId'] },
    ),
    result: { type: 'array', items: { type: 'object' } },
  },
  notes_restore_revision: {
    args: objectSchema(
      {
        noteId: { type: 'string' },
        revisionId: { type: 'string' },
        expectedUpdatedAt: { type: ['number', 'null'], minimum: 0 },
      },
      { required: ['noteId', 'revisionId'] },
    ),
    result: { type: 'object' },
  },
  knowledge_graph_create_relation: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            source: { type: 'string' },
            target: { type: 'string' },
            type: optionalString,
            label: optionalString,
            description: optionalString,
            confidence: { type: 'number', minimum: 0, maximum: 1 },
            weight: { type: 'number', minimum: 0 },
          },
          { required: ['source', 'target'], additionalProperties: true },
        ),
      },
      { required: ['request'] },
    ),
    result: { type: 'object' },
  },
  knowledge_graph_update_relation: {
    args: objectSchema(
      {
        relationId: { type: 'string' },
        request: objectSchema({}, { additionalProperties: true }),
        expectedUpdatedAt: { type: 'integer', minimum: 0 },
      },
      { required: ['relationId', 'request'] },
    ),
    result: { type: 'object' },
  },
  knowledge_graph_delete_relation: {
    args: objectSchema(
      {
        relationId: { type: 'string' },
        expectedUpdatedAt: { type: 'integer', minimum: 0 },
      },
      { required: ['relationId'] },
    ),
    result: objectSchema({ deleted: { type: 'boolean' } }, { required: ['deleted'] }),
  },
  library_set_paper_mineru_status: {
    args: objectSchema(
      {
        paperId: { type: 'string' },
        mineruStatus: { type: 'string', enum: ['parsed', 'missing', 'unknown'] },
        mineruCacheDir: optionalString,
      },
      { required: ['paperId', 'mineruStatus'] },
    ),
    result: objectSchema(
      {
        paperId: { type: 'string' },
        mineruStatus: { type: 'string', enum: ['parsed', 'missing', 'unknown'] },
        updatedAt: { type: 'integer', minimum: 0 },
      },
      { required: ['paperId', 'mineruStatus', 'updatedAt'], additionalProperties: true },
    ),
  },
  library_calibrate_mineru_status: {
    args: objectSchema({
      paperIds: stringArraySchema(),
      force: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 50000 },
    }),
    result: objectSchema(
      {
        checked: { type: 'integer', minimum: 0 },
        updated: { type: 'integer', minimum: 0 },
        parsed: { type: 'integer', minimum: 0 },
        missing: { type: 'integer', minimum: 0 },
        remainingUnknown: { type: 'integer', minimum: 0 },
      },
      { required: ['checked', 'updated', 'parsed', 'missing', 'remainingUnknown'] },
    ),
  },
  storage_audit_summary: {
    args: objectSchema({
      topN: { type: 'integer', minimum: 1, maximum: 50 },
      includeTopPapers: { type: 'boolean' },
    }),
    result: objectSchema(
      {
        generatedAt: { type: 'integer', minimum: 0 },
        totalBytes: { type: 'integer', minimum: 0 },
        reclaimableBytes: { type: 'integer', minimum: 0 },
        pausedProtection: { type: 'object' },
        rag: { type: 'object' },
        mineru: { type: 'object' },
        pdfAssets: { type: 'object' },
        topPapers: { type: 'array', items: { type: 'object' } },
      },
      {
        required: [
          'generatedAt',
          'totalBytes',
          'reclaimableBytes',
          'pausedProtection',
          'rag',
          'mineru',
          'pdfAssets',
          'topPapers',
        ],
        additionalProperties: true,
      },
    ),
  },
  storage_reclaim: {
    args: objectSchema(
      {
        dryRun: { type: 'boolean' },
        actions: objectSchema(
          {
            orphanRag: { type: 'boolean' },
            supersededPdfText: { type: 'boolean' },
            mineruDebugPdfs: { type: 'boolean' },
            mineruRedundantJson: { type: 'boolean' },
            mineruUnreferencedImages: { type: 'boolean' },
            mineruDeletedPaperCaches: { type: 'boolean' },
            compactRag: { type: 'boolean' },
            forceCompact: { type: 'boolean' },
            quantizeInt8: { type: 'boolean' },
          },
          { additionalProperties: false },
        ),
      },
      { required: ['actions'] },
    ),
    result: objectSchema(
      {
        dryRun: { type: 'boolean' },
        completedAt: { type: 'integer', minimum: 0 },
        pausedProtection: { type: 'object' },
        totalReclaimableBytes: { type: 'integer', minimum: 0 },
        totalFreedBytes: { type: 'integer', minimum: 0 },
        actions: { type: 'object' },
        errors: stringArraySchema(),
      },
      {
        required: [
          'dryRun',
          'completedAt',
          'pausedProtection',
          'totalReclaimableBytes',
          'totalFreedBytes',
          'actions',
          'errors',
        ],
        additionalProperties: true,
      },
    ),
  },
};

Object.freeze(COMMAND_SCHEMAS);
module.exports = { COMMAND_SCHEMAS };
