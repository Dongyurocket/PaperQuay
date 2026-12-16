'use strict';

/**
 * 类型化 IPC 命令注册表（D1-14）。
 *
 * `paperquay:invoke` 仍是单一通道，命令名仍是字符串；这里为渲染层真正使用的
 * 命令补充逐命令的 args/result schema，在 backend.invoke 里调用 handler 之前
 * 校验。校验器刻意保持小而零依赖：只支持项目实际用到的 JSON Schema 子集，
 * 遇到未知关键字直接报错，避免 schema 写错后静默失效。
 *
 * 约定：
 *   - 未登记的命令不做参数校验（仍受 ipcAllowlist 字符串白名单约束）；
 *   - `undefined` 属性按缺失处理（structured clone 会保留值为 undefined 的键）；
 *   - 大对象（patch/request/options）保持 additionalProperties: true，
 *     只约束外层命令面，避免把现有合法调用挡在门外。
 */

const SUPPORTED_KEYWORDS = new Set([
  'type',
  'required',
  'properties',
  'additionalProperties',
  'enum',
  'minimum',
  'maximum',
  'items',
  'minItems',
  'maxItems',
  'description',
  'title',
]);

const SUPPORTED_TYPES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

function schemaFailure(message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(message);
  error.code = 'IPC_SCHEMA_UNSUPPORTED';
  return error;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valueType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function typeMatches(value, type) {
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return valueType(value) === type;
}

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number' && !Number.isFinite(value)) return 'number (non-finite)';
  return typeof value;
}

function valuesEqual(left, right) {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function childPath(path, key) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/**
 * 校验 schema 本身只使用受支持的关键字与类型。未知关键字必须报错，
 * 否则拼错的 `requird`/`properties` 会让校验静默变成 no-op。
 */
function assertSupportedSchema(schema, path = 'schema') {
  if (!isPlainObject(schema)) {
    throw schemaFailure(`Unsupported IPC schema at ${path}: expected an object`);
  }

  for (const keyword of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(keyword)) {
      throw schemaFailure(`Unsupported IPC schema keyword "${keyword}" at ${path}`);
    }
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (types.length === 0) {
      throw schemaFailure(`IPC schema type array must not be empty at ${path}`);
    }
    for (const type of types) {
      if (typeof type !== 'string' || !SUPPORTED_TYPES.has(type)) {
        throw schemaFailure(`Unsupported IPC schema type "${String(type)}" at ${path}`);
      }
    }
  }

  if (schema.required !== undefined) {
    if (!Array.isArray(schema.required) || schema.required.some((key) => typeof key !== 'string')) {
      throw schemaFailure(`required must be an array of strings at ${path}`);
    }
  }

  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) {
      throw schemaFailure(`properties must be an object at ${path}`);
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      assertSupportedSchema(child, `${path}.properties.${key}`);
    }
  }

  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    throw schemaFailure(`additionalProperties must be a boolean at ${path}`);
  }

  if (schema.items !== undefined) {
    assertSupportedSchema(schema.items, `${path}.items`);
  }

  if (schema.enum !== undefined && !Array.isArray(schema.enum)) {
    throw schemaFailure(`enum must be an array at ${path}`);
  }

  for (const keyword of ['minimum', 'maximum']) {
    if (schema[keyword] !== undefined && typeof schema[keyword] !== 'number') {
      throw schemaFailure(`${keyword} must be a number at ${path}`);
    }
  }

  for (const keyword of ['minItems', 'maxItems']) {
    if (
      schema[keyword] !== undefined
      && (!Number.isInteger(schema[keyword]) || schema[keyword] < 0)
    ) {
      throw schemaFailure(`${keyword} must be a non-negative integer at ${path}`);
    }
  }

  return true;
}

function validateValue(value, schema, path, fail) {
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(value, type))) {
      fail(`${path}: expected ${types.join(' or ')}, received ${describeValue(value)}`);
      return;
    }
  }

  if (schema.enum !== undefined && !schema.enum.some((candidate) => valuesEqual(candidate, value))) {
    fail(`${path}: expected one of ${schema.enum.map((candidate) => JSON.stringify(candidate)).join(', ')}`);
    return;
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      fail(`${path}: expected number >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      fail(`${path}: expected number <= ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail(`${path}: expected at least ${schema.minItems} item(s)`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail(`${path}: expected at most ${schema.maxItems} item(s)`);
    }
    if (schema.items) {
      value.forEach((item, index) => validateValue(item, schema.items, `${path}[${index}]`, fail));
    }
  }

  if (isPlainObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        fail(`${path}.${key}: required`);
      }
    }

    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined) {
        validateValue(value[key], child, childPath(path, key), fail);
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (value[key] === undefined) continue;
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          fail(`${path}.${key}: unexpected property`);
        }
      }
    }
  }
}

function objectSchema(properties = {}, { required = [], additionalProperties = false } = {}) {
  return { type: 'object', properties, required, additionalProperties };
}

function stringArraySchema() {
  return { type: 'array', items: { type: 'string' } };
}

const optionalString = { type: ['string', 'null'] };

/**
 * 命令 -> { args, result? }。只登记已确认参数形状的命令；新增命令先登记
 * schema，再加入 ipcAllowlist。result 只在 PAPERQUAY_VALIDATE_IPC_RESULTS=1
 * 时校验，避免把历史上返回形状宽松的命令直接变成线上故障。
 */
const COMMAND_SCHEMAS = {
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
  rag_embed_text: {
    args: objectSchema(
      {
        request: objectSchema(
          {
            text: { type: 'string' },
            embedding: { type: 'object' },
          },
          { required: ['text', 'embedding'], additionalProperties: true },
        ),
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
      options: { type: ['object', 'null'] },
      rendererState: { type: ['object', 'null'] },
    }),
    result: { type: 'object' },
  },
  backup_export_start: {
    args: objectSchema(
      {
        destinationPath: { type: 'string' },
        password: { type: 'string' },
        options: { type: ['object', 'null'] },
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
  run_mineru_cloud_parse: {
    args: objectSchema(
      {
        options: objectSchema(
          {
            pdfPath: { type: 'string' },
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
  notes_delete: {
    args: objectSchema(
      {
        id: { type: 'string' },
      },
      { required: ['id'] },
    ),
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
};

const TYPED_IPC_COMMANDS = Object.freeze(Object.keys(COMMAND_SCHEMAS));

function commandSchema(command) {
  return Object.prototype.hasOwnProperty.call(COMMAND_SCHEMAS, command)
    ? COMMAND_SCHEMAS[command]
    : null;
}

function validationError(prefix, command, message) {
  /** @type {Error & { code?: string }} */
  const error = new Error(`${prefix}: ${command}: ${message}`);
  error.code = prefix;
  return error;
}

/**
 * 直接校验任意值/ schema 组合（供注册表内部与单测使用）。
 * 失败抛 `<errorPrefix>: <path>: <reason>`。
 */
function validateSchemaValue(value, schema, { path = 'value', errorPrefix = 'IPC_INVALID_VALUE' } = {}) {
  assertSupportedSchema(schema, path);
  validateValue(value, schema, path, (message) => {
    /** @type {Error & { code?: string }} */
    const error = new Error(`${errorPrefix}: ${message}`);
    error.code = errorPrefix;
    throw error;
  });
  return true;
}

/**
 * 校验 args；未登记命令返回 true（白名单仍由 ipcAllowlist 负责）。
 * 失败抛 `IPC_INVALID_ARGS: <command>: <path>: <reason>`。
 */
function validateIpcArgs(command, args) {
  const entry = commandSchema(command);
  if (!entry) return true;

  assertSupportedSchema(entry.args, `${command}.args`);
  validateValue(args, entry.args, 'args', (message) => {
    throw validationError('IPC_INVALID_ARGS', command, message);
  });
  return true;
}

/**
 * 校验 result；只有登记了 result schema 的命令才校验。
 * 失败抛 `IPC_INVALID_RESULT: <command>: <path>: <reason>`。
 */
function validateIpcResult(command, result) {
  const entry = commandSchema(command);
  if (!entry?.result) return true;

  assertSupportedSchema(entry.result, `${command}.result`);
  validateValue(result, entry.result, 'result', (message) => {
    throw validationError('IPC_INVALID_RESULT', command, message);
  });
  return true;
}

module.exports = {
  COMMAND_SCHEMAS,
  TYPED_IPC_COMMANDS,
  assertSupportedSchema,
  validateIpcArgs,
  validateIpcResult,
  validateSchemaValue,
};
