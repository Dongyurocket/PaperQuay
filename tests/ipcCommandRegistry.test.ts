import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  COMMAND_SCHEMAS,
  TYPED_IPC_COMMANDS,
  assertSupportedSchema,
  validateIpcArgs,
  validateIpcResult,
  validateSchemaValue,
} = require('../electron/ipcCommandRegistry.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { createCommandInvoker } = require('../electron/backend.cjs');

function assertInvalidArgs(command: string, args: unknown, pattern: RegExp) {
  assert.throws(
    () => validateIpcArgs(command, args),
    (error: Error) => {
      assert.ok(error instanceof Error);
      assert.ok(
        error.message.startsWith('IPC_INVALID_ARGS:'),
        `expected IPC_INVALID_ARGS prefix, got: ${error.message}`,
      );
      assert.ok(error.message.includes(command), `expected command in message: ${error.message}`);
      assert.match(error.message, pattern);
      return true;
    },
  );
}

test('every typed IPC command is allowlisted and has an args schema', () => {
  assert.ok(TYPED_IPC_COMMANDS.length >= 15);
  assert.deepEqual(
    [...TYPED_IPC_COMMANDS].sort(),
    Object.keys(COMMAND_SCHEMAS).sort(),
    'TYPED_IPC_COMMANDS must match the schema registry',
  );

  for (const command of TYPED_IPC_COMMANDS) {
    assert.equal(
      RENDERER_ALLOWED_COMMANDS.has(command),
      true,
      `${command} is typed but missing from RENDERER_ALLOWED_COMMANDS`,
    );
    const schema = COMMAND_SCHEMAS[command];
    assert.equal(schema?.args?.type, 'object', `${command} must declare object args`);
    assertSupportedSchema(schema.args, `${command}.args`);
    if (schema.result) assertSupportedSchema(schema.result, `${command}.result`);
  }
});

test('valid renderer payloads pass args validation for the typed surface', () => {
  const validCases: Array<[string, Record<string, unknown>]> = [
    ['app_settings_get', {}],
    ['app_settings_get_secrets', {}],
    ['app_settings_patch', { patch: { uiLanguage: 'en' }, expectedRevision: 3 }],
    ['app_settings_patch', { patch: {}, zoteroLocalDataDir: 'C:\\Zotero' }],
    ['app_settings_patch_secrets', { patch: { zoteroApiKey: 'k' }, expectedRevision: 0 }],
    ['app_settings_migrate_legacy', { settings: null, secrets: null, noteCitationStyle: 'apa7', zoteroLocalDataDir: null }],
    ['library_update_settings', { settings: { storageDir: 'C:\\papers', importMode: 'keep' } }],
    ['library_import_pdfs', { request: { paths: ['C:\\a.pdf'], source: 'local', metadata: {} } }],
    ['library_clear_paper_rag_index', { request: { paperId: 'paper-1' } }],
    ['library_update_paper', { request: { paperId: 'paper-1', title: 'T', expectedUpdatedAt: 12, tags: ['x'] } }],
    ['notes_update', { id: 'note-1', patch: { title: 'N' }, expectedUpdatedAt: 4 }],
    ['notes_distill_excerpt_openai_compatible', { requestId: 'req-1', options: { text: 'excerpt' } }],
    ['notes_distill_excerpt_openai_compatible', { options: { text: 'excerpt' } }],
    ['notes_distill_cancel', { requestId: 'req-1' }],
    ['delete_text_file', { path: 'C:\\Users\\me\\AppData\\Roaming\\PaperQuay\\cache.json' }],
    ['backup_import_inspect', { packagePath: 'C:\\b.pqbackup', password: 'p' }],
    [
      'backup_import_stage',
      {
        packagePath: 'C:\\b.pqbackup',
        password: 'p',
        targets: { libraryStorageDir: 'C:\\papers', notesVaultDir: null },
        currentRendererState: { localStorage: { a: 'b' } },
      },
    ],
    [
      'rag_retrieve_document_chunks',
      {
        request: {
          documentKey: 'doc-1',
          sourceType: 'pdf-text',
          topK: 6,
          queryEmbedding: [0.1, 0.2],
          queryText: 'query',
          excludedDocumentKeys: [],
          includeDiagnostics: true,
        },
      },
    ],
    [
      'rag_index_document',
      {
        request: {
          documentKey: 'doc-1',
          sourceType: 'pdf-text',
          sourceSignature: 'sig',
          embeddingModelKey: 'model',
          totalChunkCount: 1,
          chunks: [{ chunkId: 'c1', chunkIndex: 0, pageIndex: 0, text: 'hello', embedding: [0.1] }],
        },
      },
    ],
    ['rag_embed_text', { request: { text: 'hello', embedding: { baseUrl: 'http://127.0.0.1:1/v1', model: 'm' } } }],
    ['qa_sessions_list', { scopeType: 'paper', workspaceId: 'native-library:paper-1', includeMessages: true, limit: 50 }],
    ['qa_sessions_get', { sessionId: 'sess-1' }],
    ['qa_sessions_upsert', { session: { id: 'sess-1', title: 'QA', scopeType: 'global', messages: [] }, pruneRemovedMessages: false }],
    ['qa_sessions_rename', { sessionId: 'sess-1', title: 'Renamed' }],
    ['qa_sessions_delete', { sessionId: 'sess-1' }],
    ['qa_sessions_search', { query: 'Transformer', scopeType: 'all', limit: 20 }],
    ['qa_sessions_import_batch', { sessions: [{ id: 'sess-1', title: 'Legacy' }], conflictStrategy: 'keep-newer' }],
    ['zotero_lookup_key', { apiKey: 'z-key' }],
    ['zotero_list_library_items', { options: { apiKey: 'z-key', userId: '123', limit: 20 } }],
    ['zotero_download_attachment_pdf', { options: { apiKey: 'z-key', userId: '123', attachmentKey: 'ATT1' } }],
    ['zotero_detect_local_data_dir', {}],
    ['zotero_select_local_data_dir', {}],
    ['zotero_list_local_collections', { options: { dataDir: 'C:\\Zotero' } }],
    ['zotero_list_local_library_items', { options: { collectionId: 'ABC' } }],
    ['zotero_list_local_collection_items', { options: { collectionKey: 'COL1', limit: 50 } }],
    ['zotero_list_related_notes', { options: { itemKey: 'ITEM1' } }],
    ['write_text_file', { path: 'C:\\cache\\a.json', content: '{}' }],
    ['write_binary_file_base64', { path: 'C:\\cache\\a.bin', contentBase64: 'AQID' }],
    ['write_parse_edits', { parsePath: 'C:\\cache\\doc', blocks: {} }],
    ['write_mineru_repair_patch', { directory: 'C:\\cache\\doc', patch: { version: 1 } }],
    ['download_remote_file_to_path', { url: 'https://example.com/a.pdf', path: 'C:\\cache\\a.pdf', headers: null }],
    ['open_external_url', { url: 'https://example.com' }],
    ['reveal_path', { path: 'C:\\papers\\a.pdf' }],
    ['backup_export_estimate', { options: {}, rendererState: {} }],
    ['backup_export_start', { destinationPath: 'C:\\backups\\a.pqbackup', password: 'secret', options: {} }],
    ['backup_export_cancel', {}],
    ['backup_rollback_prepare', { oldDataDir: 'C:\\data\\PaperQuay.pre-import-1' }],
    ['backup_delete_old_data', { path: 'C:\\data\\PaperQuay.pre-import-1' }],
    ['backup_open_path', { path: 'C:\\backups\\a.pqbackup' }],
    ['retainpdf_start_translation', { paperId: 'paper-1' }],
    ['retainpdf_cancel_translation', { paperId: 'paper-1' }],
    ['retainpdf_retry_stage', { paperId: 'paper-1', stage: 'ocr', createNewJob: false }],
    ['retainpdf_download_side_by_side', { paperId: 'paper-1' }],
    ['run_mineru_cloud_parse', { options: { pdfPath: 'C:\\papers\\a.pdf', isOcr: true, timeoutSecs: 60 } }],
    ['reparse_block_openai_compatible', { requestId: 'r-1', options: { baseUrl: 'https://api.example.com/v1', apiKey: 'k', model: 'm', text: 'x' } }],
    ['ask_document_openai_compatible', { options: { question: 'What?' } }],
    ['ask_document_openai_compatible_stream', { requestId: 's-1', options: { question: 'What?' } }],
    ['ask_document_openai_compatible_stream_cancel', { requestId: 's-1' }],
    ['translate_blocks_openai_compatible', { options: { requestId: 't-1', blocks: [] } }],
    ['translate_text_openai_compatible', { options: { text: 'hello' } }],
    ['translate_cancel', { requestId: 't-1' }],
    ['library_delete_paper', { request: { paperId: 'paper-1', deleteFiles: false } }],
    ['library_batch_delete_papers', { request: { paperIds: ['p1', 'p2'], deleteFiles: true } }],
    ['library_batch_update_papers', { request: { paperIds: ['p1'], isFavorite: true, tier: 'T1' } }],
    ['notes_create', { request: { title: 'Note', content: 'Body' } }],
    ['notes_delete', { id: 'note-1' }],
    ['knowledge_graph_create_relation', { request: { source: 'paper:1', target: 'paper:2', label: 'extends' } }],
    ['knowledge_graph_update_relation', { relationId: 'rel-1', request: { label: 'refines' } }],
    ['knowledge_graph_delete_relation', { relationId: 'rel-1', expectedUpdatedAt: 10 }],
  ];

  for (const [command, args] of validCases) {
    assert.equal(validateIpcArgs(command, args), true, `${command} rejected a valid payload`);
  }

  // Untyped read-only commands stay on the string allowlist only.
  assert.equal(validateIpcArgs('get_app_default_paths', {}), true);
  assert.equal(validateIpcArgs('not_a_command', { anything: true }), true);
});

test('invalid payloads are rejected with command and path in the message', () => {
  assertInvalidArgs('app_settings_patch', null, /args: expected object/);
  assertInvalidArgs('app_settings_patch', {}, /args\.patch: required/);
  assertInvalidArgs('app_settings_patch', { patch: [] }, /args\.patch: expected object, received array/);
  assertInvalidArgs('app_settings_patch', { patch: {}, expectedRevision: 1.5 }, /args\.expectedRevision: expected integer/);
  assertInvalidArgs('app_settings_patch', { patch: {}, expectedRevision: -1 }, /args\.expectedRevision: expected number >= 0/);
  assertInvalidArgs('app_settings_patch', { patch: {}, bogus: true }, /args\.bogus: unexpected property/);

  assertInvalidArgs('library_import_pdfs', { request: {} }, /args\.request\.paths: required/);
  assertInvalidArgs(
    'library_import_pdfs',
    { request: { paths: ['ok.pdf', 42] } },
    /args\.request\.paths\[1\]: expected string, received number/,
  );
  assertInvalidArgs('library_import_pdfs', { request: { paths: 'C:\\a.pdf' } }, /args\.request\.paths: expected array/);

  assertInvalidArgs('library_clear_paper_rag_index', {}, /args\.request: required/);
  assertInvalidArgs('library_clear_paper_rag_index', { request: {} }, /args\.request\.paperId: required/);
  assertInvalidArgs('library_clear_paper_rag_index', { request: { paperId: 123 } }, /args\.request\.paperId: expected string/);
  assertInvalidArgs('library_update_paper', { request: { title: 'no id' } }, /args\.request\.paperId: required/);
  assertInvalidArgs('notes_update', { id: 'n', patch: null }, /args\.patch: expected object, received null/);
  assertInvalidArgs('notes_update', { id: 7, patch: {} }, /args\.id: expected string/);
  assertInvalidArgs('notes_distill_excerpt_openai_compatible', { requestId: 'r' }, /args\.options: required/);
  assertInvalidArgs('notes_distill_excerpt_openai_compatible', { requestId: 42, options: {} }, /args\.requestId: expected string/);
  assertInvalidArgs('notes_distill_cancel', {}, /args\.requestId: required/);
  assertInvalidArgs('notes_distill_cancel', { requestId: 123 }, /args\.requestId: expected string/);
  assertInvalidArgs('delete_text_file', {}, /args\.path: required/);
  assertInvalidArgs('delete_text_file', { path: 42 }, /args\.path: expected string/);

  assertInvalidArgs('backup_import_inspect', { packagePath: 'C:\\b', password: 5 }, /args\.password: expected string/);
  assertInvalidArgs(
    'backup_import_stage',
    { packagePath: 'C:\\b', password: 'p', targets: { notesVaultDir: null } },
    /args\.targets\.libraryStorageDir: required/,
  );

  assertInvalidArgs('rag_embed_text', { request: { text: 'x' } }, /args\.request\.embedding: required/);
  assertInvalidArgs(
    'rag_retrieve_document_chunks',
    { request: { queryEmbedding: [0.1, 'x'] } },
    /args\.request\.queryEmbedding\[1\]: expected number/,
  );
  assertInvalidArgs(
    'rag_retrieve_document_chunks',
    { request: { topK: 0 } },
    /args\.request\.topK: expected number >= 1/,
  );
  assertInvalidArgs(
    'rag_retrieve_document_chunks',
    { request: { topK: 201 } },
    /args\.request\.topK: expected number <= 200/,
  );
  assertInvalidArgs(
    'library_import_pdfs',
    { request: { paths: [], source: 'dropbox' } },
    /args\.request\.source: expected one of/,
  );
  assertInvalidArgs('qa_sessions_get', {}, /args\.sessionId: required/);
  assertInvalidArgs('qa_sessions_upsert', { session: {} }, /args\.session\.id: required/);
  assertInvalidArgs('qa_sessions_search', { query: 'hi', scopeType: 'invalid' }, /args\.scopeType: expected one of/);
  assertInvalidArgs('qa_sessions_import_batch', { sessions: 'not-array' }, /args\.sessions: expected array/);
  assertInvalidArgs('zotero_list_local_library_items', { options: [] }, /args\.options: expected object/);
  assertInvalidArgs('zotero_lookup_key', {}, /args\.apiKey: required/);
  assertInvalidArgs('zotero_download_attachment_pdf', { options: 'bad' }, /args\.options: expected object/);
  assertInvalidArgs('write_text_file', { path: 'C:\\a.txt' }, /args\.content: required/);
  assertInvalidArgs('write_text_file', { path: 123, content: 'x' }, /args\.path: expected string/);
  assertInvalidArgs('write_binary_file_base64', { path: 'C:\\a.bin', contentBase64: 42 }, /args\.contentBase64: expected string/);
  assertInvalidArgs('download_remote_file_to_path', { url: 'https://x', path: 'C:\\a', headers: 'bad' }, /args\.headers: expected object or null/);
  assertInvalidArgs('open_external_url', { url: 42 }, /args\.url: expected string/);
  assertInvalidArgs('reveal_path', {}, /args\.path: required/);
  assertInvalidArgs('backup_export_start', { destinationPath: 'C:\\b.pqbackup' }, /args\.password: required/);
  assertInvalidArgs('backup_rollback_prepare', { oldDataDir: 7 }, /args\.oldDataDir: expected string/);
  assertInvalidArgs('backup_delete_old_data', {}, /args\.path: required/);
  assertInvalidArgs('retainpdf_start_translation', {}, /args\.paperId: required/);
  assertInvalidArgs('retainpdf_retry_stage', { paperId: 'p1', stage: 'invalid' }, /args\.stage: expected one of/);
  assertInvalidArgs('run_mineru_cloud_parse', { options: {} }, /args\.options\.pdfPath: required/);
  assertInvalidArgs('reparse_block_openai_compatible', { requestId: 'r1' }, /args\.options: required/);
  assertInvalidArgs('ask_document_openai_compatible_stream', { options: {} }, /args\.requestId: required/);
  assertInvalidArgs('library_batch_delete_papers', { request: { paperIds: 'p1' } }, /args\.request\.paperIds: expected array/);
  assertInvalidArgs('library_batch_update_papers', { request: { paperIds: [123] } }, /args\.request\.paperIds\[0\]: expected string/);
  assertInvalidArgs('knowledge_graph_create_relation', { request: { source: 'a' } }, /args\.request\.target: required/);
});

test('E2 ratchet: every allowlisted high-risk write/delete/network/file/backup/zotero IPC command must declare an args schema', () => {
  const highRiskPatterns = [
    /^write_/,
    /^delete_/,
    /^download_/,
    /^open_external_/,
    /^reveal_/,
    /^backup_(?!get_status$|select_)/,
    /^retainpdf_(?:start|cancel|retry|download)_/,
    /^run_mineru_/,
    /^reparse_block_/,
    /^ask_document_/,
    /^translate_/,
    /^zotero_/,
    /^library_(?:delete_paper|batch_)/,
    /^notes_(?:create|update|delete)$/,
    /^knowledge_graph_(?:create|update|delete)_/,
  ];

  const missing: string[] = [];
  for (const command of RENDERER_ALLOWED_COMMANDS) {
    if (highRiskPatterns.some((pattern) => pattern.test(command)) && !COMMAND_SCHEMAS[command]) {
      missing.push(command);
    }
  }
  assert.deepEqual(
    missing,
    [],
    `High-risk IPC command(s) missing runtime schema in electron/ipcCommandRegistry.cjs: ${missing.join(', ')}`,
  );
  assert.ok(TYPED_IPC_COMMANDS.length >= 70, `expected >= 70 typed IPC commands, got ${TYPED_IPC_COMMANDS.length}`);

  // Unidirectional ratchet: freeze the count of allowlisted IPC commands without
  // runtime schemas so newly added commands cannot silently bypass validation.
  const MAX_UNTYPED_IPC_COMMANDS = 114;
  const untypedCommands = [...RENDERER_ALLOWED_COMMANDS].filter((command) => !COMMAND_SCHEMAS[command]);
  assert.ok(
    untypedCommands.length <= MAX_UNTYPED_IPC_COMMANDS,
    `Untyped allowlisted IPC command count grew to ${untypedCommands.length} (ceiling ${MAX_UNTYPED_IPC_COMMANDS}). Declare an args schema in electron/ipcCommandRegistry.cjs for every newly added command.`,
  );
});

test('schema documents reject unknown keywords with a clear error', () => {
  assert.throws(
    () => assertSupportedSchema({ type: 'string', pattern: '^a' }, 'demo.args'),
    /Unsupported IPC schema keyword "pattern" at demo\.args/,
  );
  assert.throws(
    () => assertSupportedSchema({ type: 'object', properties: { a: { type: 'date' } } }, 'demo.args'),
    /Unsupported IPC schema type "date" at demo\.args\.properties\.a/,
  );
  assert.throws(
    () => assertSupportedSchema({ type: 'object', additionalProperties: { type: 'string' } }, 'demo.args'),
    /additionalProperties must be a boolean/,
  );
  assert.doesNotThrow(() => assertSupportedSchema({ type: ['string', 'null'] }, 'demo.args'));
});

test('validator supports the documented JSON Schema subset', () => {
  assert.equal(validateSchemaValue(3, { type: 'integer', minimum: 1, maximum: 5 }, { path: 'demo' }), true);
  assert.equal(validateSchemaValue('apa7', { type: 'string', enum: ['apa7', 'ieee'] }, { path: 'demo' }), true);
  assert.equal(
    validateSchemaValue([1, 2], { type: 'array', minItems: 1, maxItems: 2, items: { type: 'number' } }, { path: 'demo' }),
    true,
  );
  assert.throws(
    () => validateSchemaValue([], { type: 'array', minItems: 1 }, { path: 'demo' }),
    /IPC_INVALID_VALUE: demo: expected at least 1 item\(s\)/,
  );
  assert.throws(
    () => validateSchemaValue([1, 2, 3], { type: 'array', maxItems: 2 }, { path: 'demo' }),
    /IPC_INVALID_VALUE: demo: expected at most 2 item\(s\)/,
  );
  assert.throws(
    () => validateSchemaValue('mla', { type: 'string', enum: ['apa7', 'ieee'] }, { path: 'demo' }),
    /IPC_INVALID_VALUE: demo: expected one of/,
  );
  assert.throws(
    () => validateSchemaValue(7, { type: 'integer', maximum: 5 }, { path: 'demo' }),
    /IPC_INVALID_VALUE: demo: expected number <= 5/,
  );
  assert.throws(
    () => validateSchemaValue(2.5, { type: 'integer' }, { path: 'demo' }),
    /IPC_INVALID_VALUE: demo: expected integer, received number/,
  );
});

test('result validation is opt-in and reports JSON-pointer-ish paths', () => {
  assert.equal(validateIpcResult('rag_embed_text', [0.1, 0.2]), true);
  assert.equal(validateIpcResult('library_clear_paper_rag_index', { paperId: 'paper-1', removed: true }), true);
  assert.equal(validateIpcResult('app_settings_get', { revision: 1, settings: {} }), true);
  // Commands without a declared result schema are not validated.
  assert.equal(validateIpcResult('rag_index_document', undefined), true);

  assert.throws(
    () => validateIpcResult('rag_embed_text', [0.1, 'nope']),
    (error: Error) => {
      assert.ok(error.message.startsWith('IPC_INVALID_RESULT:'));
      assert.match(error.message, /rag_embed_text/);
      assert.match(error.message, /result\[1\]: expected number, received string/);
      return true;
    },
  );
  assert.throws(
    () => validateIpcResult('app_settings_patch', { revision: 1 }),
    /IPC_INVALID_RESULT: app_settings_patch: result\.ok: required/,
  );
});

test('createCommandInvoker validates args before the handler and gates result checks by env', async () => {
  const calls: Array<[string, unknown]> = [];
  const invoke = createCommandInvoker({
    app_settings_patch: async (args: unknown) => {
      calls.push(['app_settings_patch', args]);
      return { ok: true, revision: 1 };
    },
    rag_embed_text: async () => {
      calls.push(['rag_embed_text', null]);
      return ['not-a-number'];
    },
  });

  await assert.rejects(
    invoke('app_settings_patch', { patch: null }),
    /IPC_INVALID_ARGS: app_settings_patch: args\.patch: expected object/,
  );
  assert.deepEqual(calls, [], 'invalid args must never reach the handler');

  await assert.rejects(invoke('unknown_command', {}), /Unsupported Electron command: unknown_command/);

  const previous = process.env.PAPERQUAY_VALIDATE_IPC_RESULTS;
  try {
    delete process.env.PAPERQUAY_VALIDATE_IPC_RESULTS;
    assert.deepEqual(await invoke('app_settings_patch', { patch: { uiLanguage: 'en' } }), {
      ok: true,
      revision: 1,
    });
    assert.deepEqual(await invoke('rag_embed_text', { request: { text: 'x', embedding: {} } }), [
      'not-a-number',
    ]);

    process.env.PAPERQUAY_VALIDATE_IPC_RESULTS = '1';
    await assert.rejects(
      invoke('rag_embed_text', { request: { text: 'x', embedding: {} } }),
      /IPC_INVALID_RESULT: rag_embed_text: result\[0\]: expected number/,
    );
    assert.deepEqual(await invoke('app_settings_patch', { patch: {} }), { ok: true, revision: 1 });
  } finally {
    if (previous === undefined) delete process.env.PAPERQUAY_VALIDATE_IPC_RESULTS;
    else process.env.PAPERQUAY_VALIDATE_IPC_RESULTS = previous;
  }
});
