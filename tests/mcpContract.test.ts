import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  SERVER_NAME,
  SERVER_VERSION,
  TOOLS,
  PROMPTS,
  createToolHandlers,
  handleToolCall,
  detectUnknownArguments,
  createErrorEnvelope,
  parseStructuredErrorText,
  handleMessage,
} = require('../electron/mcp/mcpTools.cjs');
const { DatabaseSync } = require('../electron/backend/nodeSqlite.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');

const EXPECTED_TOOL_COUNT = 105;

function createFakeService(overrides: Record<string, (...args: any[]) => any> = {}) {
  const calls: Array<{ method: string; args: any[] }> = [];
  const service = new Proxy({}, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined;
      if (overrides[property]) return overrides[property];
      if (property === 'markExternalWrite') return () => true;
      if (property === 'assertWritable') return () => ({ requireVersion: false, warning: null });
      return (...args: any[]) => {
        calls.push({ method: property, args });
        return { ok: true, method: property };
      };
    },
  });
  return { service, calls };
}

function createResponders() {
  const results: Array<{ id: unknown; result: any }> = [];
  const errors: Array<{ id: unknown; code: number; message: string; data?: any }> = [];
  return {
    results,
    errors,
    sendResult(id: unknown, result: any) {
      results.push({ id, result });
    },
    sendError(id: unknown, code: number, message: string, data?: any) {
      errors.push({ id, code, message, data });
    },
  };
}

async function callMessage(service: any, message: any, serverVersion?: string, context: any = {}) {
  const responders = createResponders();
  await handleMessage({
    service,
    message,
    sendResult: responders.sendResult,
    sendError: responders.sendError,
    ...(serverVersion ? { serverVersion } : {}),
    ...context,
  });
  return responders;
}

function schemaDefault(toolName: string, property: string) {
  const tool = TOOLS.find((item: any) => item.name === toolName);
  assert.ok(tool, `missing tool ${toolName}`);
  return tool.inputSchema.properties[property]?.default;
}

const camelCase = (name: string) => name.replace(/_([a-z])/g, (_match, char: string) => char.toUpperCase());

function minimalArguments(tool: any) {
  const args: Record<string, any> = {};
  for (const key of tool.inputSchema?.required ?? []) {
    const schema = tool.inputSchema.properties[key];
    if (schema.enum?.length) args[key] = schema.enum[0];
    else if (schema.type === 'array') args[key] = [];
    else if (schema.type === 'object') args[key] = {};
    else if (schema.type === 'boolean') args[key] = false;
    else if (schema.type === 'integer') args[key] = schema.minimum ?? 0;
    else if (schema.type === 'number') args[key] = 0;
    else args[key] = 'test';
  }
  if (tool.name === 'preview_attachment_change') args.sourcePath = 'test.pdf';
  if (tool.name === 'inspect_pdf_identity') args.paperId = 'test';
  if (tool.name === 'update_version_pdf') args.label = 'accepted';
  if (tool.name === 'update_translated_pdf') args.language = 'en';
  return args;
}

test('tool registry exposes the expected uniquely named tools', () => {
  assert.equal(TOOLS.length, EXPECTED_TOOL_COUNT);
  const names = TOOLS.map((tool: any) => tool.name);
  assert.equal(new Set(names).size, names.length, 'tool names must be unique');
  assert.equal(SERVER_NAME, 'paperquay-knowledge-mcp');
  assert.equal(SERVER_VERSION, require('../package.json').version);
});

test('every TOOLS entry has a handler and every handler is a TOOLS entry', () => {
  const { service } = createFakeService();
  const handlers = createToolHandlers(service);
  const toolNames = TOOLS.map((tool: any) => tool.name).sort();
  assert.deepEqual(Object.keys(handlers).sort(), toolNames);
  for (const name of toolNames) {
    assert.equal(typeof handlers[name], 'function', `${name} must have a handler`);
  }
});

test('every required field is declared in the tool properties', () => {
  for (const tool of TOOLS) {
    assert.equal(tool.inputSchema?.type, 'object', `${tool.name} schema type`);
    const properties = tool.inputSchema?.properties ?? {};
    for (const required of tool.inputSchema?.required ?? []) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(properties, required),
        `${tool.name} requires undeclared property ${required}`,
      );
    }
  }
});

test('documented defaults are present in the schemas', () => {
  assert.equal(schemaDefault('search_papers', 'limit'), 10);
  assert.equal(schemaDefault('search_knowledge_base', 'limit'), 8);
  assert.equal(schemaDefault('search_knowledge_base', 'mode'), 'auto');
  assert.equal(schemaDefault('read_paper_content', 'limit'), 20);
  assert.equal(schemaDefault('search_notes', 'limit'), 10);
  assert.equal(schemaDefault('search_notes', 'mode'), 'auto');
  assert.equal(schemaDefault('get_note', 'offset'), 0);
  assert.equal(schemaDefault('get_note', 'limit'), 12000);
  assert.equal(schemaDefault('zotero_search_items', 'limit'), 50);
  assert.equal(schemaDefault('delete_papers', 'deleteFiles'), false);
  assert.equal(schemaDefault('remove_translated_pdf', 'deleteFile'), false);
});

test('schema defaults are applied before dispatch to the service', async () => {
  for (const tool of TOOLS) {
    const properties = tool.inputSchema?.properties ?? {};
    const defaults = Object.entries(properties)
      .filter(([, schema]: [string, any]) => (
        schema && Object.prototype.hasOwnProperty.call(schema, 'default')
      ))
      .map(([key, schema]: [string, any]) => [key, schema.default]);
    if (defaults.length === 0) continue;

    const { service, calls } = createFakeService();
     await handleToolCall(service, tool.name, minimalArguments(tool));

    assert.equal(calls.length, 1, `${tool.name} must dispatch exactly once`);
    const received = calls[0].args[0] ?? {};
    for (const [key, value] of defaults) {
      assert.deepEqual(received[key], value, `${tool.name}.${key} default must reach the service`);
    }
  }
});

test('tools/list returns the exported TOOLS array', async () => {
  const { service } = createFakeService();
  const responders = await callMessage(service, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(responders.errors.length, 0);
  assert.equal(responders.results.length, 1);
  assert.equal(responders.results[0].id, 1);
  assert.deepEqual(responders.results[0].result, { tools: TOOLS });
});

test('every tool declares valid MCP annotations aligned with read/write guards', () => {
  const readOnlyTools = TOOLS.filter((tool: any) => tool.annotations?.readOnlyHint === true);
  const writeTools = TOOLS.filter((tool: any) => tool.annotations?.readOnlyHint === false);

  assert.equal(readOnlyTools.length, 52, 'expected 52 read-only MCP tools');
  assert.equal(writeTools.length, 53, 'expected 53 write MCP tools');
  assert.equal(readOnlyTools.length + writeTools.length, TOOLS.length);

  for (const tool of TOOLS) {
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name}.annotations.readOnlyHint`);
    assert.equal(typeof tool.annotations?.destructiveHint, 'boolean', `${tool.name}.annotations.destructiveHint`);
    assert.equal(typeof tool.annotations?.idempotentHint, 'boolean', `${tool.name}.annotations.idempotentHint`);
    assert.equal(typeof tool.annotations?.openWorldHint, 'boolean', `${tool.name}.annotations.openWorldHint`);

    const hasWriteGuard = Object.prototype.hasOwnProperty.call(
      tool.inputSchema?.properties ?? {},
      'allowWhileAppRunning',
    );
    assert.equal(
      hasWriteGuard,
      !tool.annotations.readOnlyHint,
      `${tool.name} readOnlyHint must match allowWhileAppRunning presence`,
    );
  }
});

test('initialize negotiates supported protocol versions and falls back to 2024-11-05', async () => {
  const { service } = createFakeService();
  const modern = await callMessage(service, {
    jsonrpc: '2.0',
    id: 11,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26' },
  });
  assert.equal(modern.results[0].result.protocolVersion, '2025-03-26');
  assert.deepEqual(modern.results[0].result.capabilities.resources, {
    subscribe: false,
    listChanged: false,
  });

  const legacy = await callMessage(service, {
    jsonrpc: '2.0',
    id: 12,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05' },
  });
  assert.equal(legacy.results[0].result.protocolVersion, '2024-11-05');

  const fallback = await callMessage(service, {
    jsonrpc: '2.0',
    id: 13,
    method: 'initialize',
    params: { protocolVersion: '2099-01-01' },
  });
  assert.equal(fallback.results[0].result.protocolVersion, '2024-11-05');
});

test('protocol session negotiation controls structuredContent while preserving text JSON', async () => {
  const { service } = createFakeService({ searchPapers: () => ({ papers: [{ id: 'p1' }] }) });
  const session: Record<string, string> = {};
  const modernInit = await callMessage(service, {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' },
  }, undefined, { session });
  assert.equal(modernInit.results[0].result.protocolVersion, '2025-06-18');
  assert.equal(session.protocolVersion, '2025-06-18');
  const modern = await callMessage(service, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'search_papers', arguments: { query: 'attention' } },
  }, undefined, { session });
  assert.deepEqual(modern.results[0].result.structuredContent, { papers: [{ id: 'p1' }] });
  assert.deepEqual(JSON.parse(modern.results[0].result.content[0].text), { papers: [{ id: 'p1' }] });

  const legacySession: Record<string, string> = {};
  await callMessage(service, {
    jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2024-11-05' },
  }, undefined, { session: legacySession });
  const legacy = await callMessage(service, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'search_papers', arguments: { query: 'attention' } },
  }, undefined, { session: legacySession });
  assert.equal(Object.prototype.hasOwnProperty.call(legacy.results[0].result, 'structuredContent'), false);

  const { service: nullService } = createFakeService({ getQaSession: () => null });
  const missingData = await callMessage(nullService, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'get_qa_session', arguments: { sessionId: 'missing' } },
  }, undefined, { session: { protocolVersion: '2025-06-18' } });
  assert.equal(missingData.results[0].result.isError, false);
  assert.equal(JSON.parse(missingData.results[0].result.content[0].text), null);
  assert.equal(Object.prototype.hasOwnProperty.call(missingData.results[0].result, 'structuredContent'), false);
});

test('structured error envelopes expose retry guidance and stable text parsing', async () => {
  let invocationCount = 0;
  const { service } = createFakeService({
    updatePaper: () => {
      invocationCount += 1;
      throw Object.assign(new Error('stale version'), { code: 'PAPER_CONFLICT', details: { currentUpdatedAt: 4 } });
    },
  });
  const session: Record<string, string> = { protocolVersion: '2025-03-26' };
  const response = await callMessage(service, {
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'update_paper', arguments: { paperId: 'p1', title: 'x' } },
  }, undefined, { session });
  const result = response.results[0].result;
  assert.equal(invocationCount, 1);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.errorCode, 'PAPER_CONFLICT');
  assert.equal(result.structuredContent.retryable, true);
  assert.match(result.structuredContent.recoveryHint, /re-read|Re-read/i);
  assert.equal(parseStructuredErrorText(result.content[0].text).details.currentUpdatedAt, 4);
});

test('PDF lifecycle errors use stable structured codes and recovery hints', () => {
  const cases: Array<[string, string, RegExp]> = [
    ['PREVIEW_REQUIRED', 'PREVIEW_REQUIRED', /preview_attachment_change/],
    ['VERSION_CONFLICT', 'PAPER_CONFLICT', /refresh expectedUpdatedAt/i],
    ['EACCES', 'FILE_PERMISSION_DENIED', /permissions/i],
    ['EBUSY', 'FILE_LOCKED', /Close applications/i],
    ['SHARED_DELETE_BLOCKED', 'SHARED_FILE_CANNOT_BE_DELETED', /deleteFile false/i],
    ['LOCATOR_LAYOUT_CONFLICT', 'LAYOUT_CONFLICT', /layout/i],
    ['NO_PRIMARY_ATTACHMENT', 'NO_PRIMARY_PDF', /primary original PDF/i],
    ['SOURCE_REVISION_CONFLICT', 'STALE_SOURCE', /latest paper details/i],
  ];
  for (const [inputCode, expectedCode, hint] of cases) {
    const envelope = createErrorEnvelope('replace_original_pdf', Object.assign(new Error('rejected'), { code: inputCode }));
    assert.equal(envelope.errorCode, expectedCode);
    assert.match(envelope.recoveryHint, hint);
  }
});

test('initialize reports the server name and an injectable version', async () => {
  const { service } = createFakeService();
  const responders = await callMessage(
    service,
    { jsonrpc: '2.0', id: 7, method: 'initialize', params: {} },
    '9.9.9-test',
  );
  assert.equal(responders.errors.length, 0);
  assert.deepEqual(responders.results[0].result.serverInfo, {
    name: SERVER_NAME,
    version: '9.9.9-test',
  });
});

test('tools/call dispatches to the matching service method and wraps text content', async () => {
  for (const [index, tool] of TOOLS.entries()) {
    const { service, calls } = createFakeService();
    const responders = await callMessage(service, {
      jsonrpc: '2.0',
      id: index + 1,
      method: 'tools/call',
       params: { name: tool.name, arguments: minimalArguments(tool) },
    });

    assert.equal(responders.errors.length, 0, `${tool.name} must not produce a JSON-RPC error`);
    const expectedMethod = camelCase(tool.name);
    assert.deepEqual(calls.map((call) => call.method), [expectedMethod], tool.name);

    const result = responders.results[0].result;
    assert.equal(result.isError, false, tool.name);
    assert.equal(result.content.length, 1, tool.name);
    assert.equal(result.content[0].type, 'text', tool.name);
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true, method: expectedMethod });
  }
});

test('read_paper_figure base64 becomes an image content block', async () => {
  const { service } = createFakeService({
    readPaperFigure: () => ({
      found: true,
      blockId: 'page-1-block-1',
      mimeType: 'image/png',
      base64: 'AAAA',
    }),
  });
  const responders = await callMessage(service, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'read_paper_figure', arguments: { paperId: 'paper-1', blockId: 'page-1-block-1' } },
  });

  const result = responders.results[0].result;
  assert.equal(result.isError, false);
  assert.equal(result.content.length, 2);
  assert.equal(result.content[0].type, 'text');
  const metadata = JSON.parse(result.content[0].text);
  assert.equal(metadata.base64, undefined, 'base64 must not be duplicated in the text block');
  assert.equal(metadata.blockId, 'page-1-block-1');
  assert.deepEqual(result.content[1], { type: 'image', data: 'AAAA', mimeType: 'image/png' });
});

test('read_paper_figure defaults the image mime type to image/jpeg', async () => {
  const { service } = createFakeService({
    readPaperFigure: () => ({ found: true, blockId: 'b', base64: 'BBBB' }),
  });
  const responders = await callMessage(service, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'read_paper_figure', arguments: { paperId: 'paper-1' } },
  });
  assert.deepEqual(responders.results[0].result.content[1], {
    type: 'image',
    data: 'BBBB',
    mimeType: 'image/jpeg',
  });
});

test('unknown tool yields an isError result naming the tool', async () => {
  const { service } = createFakeService();
  const responders = await callMessage(service, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'not_a_tool', arguments: {} },
  });
  assert.equal(responders.errors.length, 0);
  const result = responders.results[0].result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown tool: not_a_tool/);
});

test('write conflicts keep PAPER_CONFLICT, NOTE_CONFLICT, and CATEGORY_CONFLICT codes', async () => {
  const cases = [
    { tool: 'update_paper', method: 'updatePaper', code: 'PAPER_CONFLICT' },
    { tool: 'update_note', method: 'updateNote', code: 'NOTE_CONFLICT' },
    { tool: 'manage_category', method: 'manageCategory', code: 'CATEGORY_CONFLICT' },
  ];

  for (const { tool, method, code } of cases) {
    const conflict = Object.assign(new Error('stale version'), {
      code,
      details: { currentUpdatedAt: 7 },
    });
    const { service } = createFakeService({
      [method]: () => {
        throw conflict;
      },
    });
    const responders = await callMessage(service, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
       params: { name: tool, arguments: minimalArguments(TOOLS.find((item: any) => item.name === tool)) },
    });

    const result = responders.results[0].result;
    assert.equal(result.isError, true, tool);
    assert.match(result.content[0].text, new RegExp(code), tool);
    assert.match(result.content[0].text, /stale version/, tool);
    assert.match(result.content[0].text, /currentUpdatedAt/, `${tool} details must be preserved`);
  }
});

test('tools/call without a tool name returns JSON-RPC -32602', async () => {
  const { service } = createFakeService();
  const responders = await callMessage(service, {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {},
  });
  assert.equal(responders.results.length, 0);
  assert.equal(responders.errors.length, 1);
  assert.equal(responders.errors[0].id, 2);
  assert.equal(responders.errors[0].code, -32602);
  assert.equal(responders.errors[0].message, 'Tool name is required');
});

test('resources methods are registered and unknown methods return JSON-RPC -32601', async () => {
  const { service } = createFakeService({
    getLibraryOverview: () => ({ available: true, papers: 2 }),
    getPaperBrief: ({ paperId }: any) => ({ paperId }),
    getPaperOutline: ({ paperId }: any) => ({ paperId, sections: [] }),
  });
  const resources = await callMessage(service, {
    jsonrpc: '2.0', id: 30, method: 'resources/list', params: {},
  });
  assert.equal(resources.errors.length, 0);
  assert.equal(resources.results[0].result.resources.length, 3);
  assert.ok(
    resources.results[0].result.resources.some(
      (resource: { uri: string }) => resource.uri === 'paperquay://server/capabilities',
    ),
    'resources/list must include paperquay://server/capabilities',
  );
  const templates = await callMessage(service, {
    jsonrpc: '2.0', id: 31, method: 'resources/templates/list', params: {},
  });
  assert.equal(templates.errors.length, 0);
  assert.equal(templates.results[0].result.resourceTemplates.length, 2);
  const overview = await callMessage(service, {
    jsonrpc: '2.0', id: 33, method: 'resources/read',
    params: { uri: 'paperquay://library/overview' },
  });
  assert.equal(overview.errors.length, 0);
  assert.deepEqual(JSON.parse(overview.results[0].result.contents[0].text), { available: true, papers: 2 });
  const charter = await callMessage(service, {
    jsonrpc: '2.0', id: 34, method: 'resources/read',
    params: { uri: 'paperquay://notes/charter' },
  });
  assert.match(charter.results[0].result.contents[0].text, /PaperQuay 笔记宪章/);
  const brief = await callMessage(service, {
    jsonrpc: '2.0', id: 35, method: 'resources/read',
    params: { uri: 'paperquay://paper/p1/brief' },
  });
  assert.deepEqual(JSON.parse(brief.results[0].result.contents[0].text), { paperId: 'p1' });
  const invalidResource = await callMessage(service, {
    jsonrpc: '2.0', id: 36, method: 'resources/read',
    params: { uri: 'paperquay://paper/p1/unknown' },
  });
  assert.equal(invalidResource.errors[0].code, -32002);
  const missingPaperResource = await callMessage(createFakeService({
    getPaperBrief: () => { throw new Error('Paper does not exist: missing'); },
  }).service, {
    jsonrpc: '2.0', id: 37, method: 'resources/read',
    params: { uri: 'paperquay://paper/missing/brief' },
  });
  assert.equal(missingPaperResource.errors[0].code, -32002);
  const responders = await callMessage(service, {
    jsonrpc: '2.0',
    id: 32,
    method: 'not/a_method',
    params: {},
  });
  assert.equal(responders.results.length, 0);
  assert.equal(responders.errors.length, 1);
  assert.equal(responders.errors[0].id, 32);
  assert.equal(responders.errors[0].code, -32601);
  assert.equal(responders.errors[0].message, 'Method not found: not/a_method');
});

// Windows 上杀毒/索引软件可能短暂持有临时目录句柄，重试后仍失败则由 OS 兜底清理。
function cleanupDir(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error: any) {
    console.warn(`cleanup skipped for ${dir}: ${error?.code ?? error}`);
  }
}

function setupLibraryFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-contract-'));
  const db = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'));
  db.exec(`
    CREATE TABLE papers (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      title_zh TEXT,
      year TEXT,
      publication TEXT,
      doi TEXT,
      url TEXT,
      abstract_text TEXT,
      item_type TEXT,
      imported_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_read_at INTEGER,
      reading_progress REAL NOT NULL,
      is_favorite INTEGER NOT NULL,
      user_note TEXT,
      ai_summary TEXT,
      citation TEXT,
      source TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      rag_enabled INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE authors (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );
    CREATE TABLE tags (
      id TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );
    CREATE TABLE paper_keywords (
      paper_id TEXT NOT NULL,
      keyword TEXT NOT NULL,
      sort_order INTEGER NOT NULL
    );
  `);
  db.exec(`
    INSERT INTO papers (id, title, year, publication, doi, abstract_text, item_type, imported_at, updated_at, reading_progress, is_favorite, source, sort_order)
    VALUES
      ('paper-1', 'Attention Is All You Need', '2017', 'NeurIPS', '10.1000/transformer', 'Sequence transduction with attention.', 'journalArticle', 1, 1, 0.5, 1, 'local', 0),
      ('paper-2', 'Deep Residual Learning for Image Recognition', '2016', 'CVPR', '10.1000/resnet', 'Deeper neural networks are harder to train.', 'conferencePaper', 2, 2, 0.1, 0, 'local', 1);
    INSERT INTO authors (id, paper_id, name, sort_order) VALUES
      ('a1', 'paper-1', 'Ashish Vaswani', 0),
      ('a2', 'paper-2', 'Kaiming He', 0);
    INSERT INTO tags (id, paper_id, name, sort_order) VALUES
      ('t1', 'paper-1', 'transformer', 0),
      ('t2', 'paper-2', 'visiontag', 0);
  `);
  db.close();
  return dataDir;
}

test('search_papers filters by tag and matches tags in free text', () => {
  const dataDir = setupLibraryFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    const byTag = service.searchPapers({ tag: 'visiontag' });
    assert.equal(byTag.total, 1);
    assert.equal(byTag.papers[0].id, 'paper-2');

    const byTagCaseInsensitive = service.searchPapers({ tag: 'VISIONTAG' });
    assert.equal(byTagCaseInsensitive.total, 1);
    assert.equal(byTagCaseInsensitive.papers[0].id, 'paper-2');

    const otherTag = service.searchPapers({ tag: 'transformer' });
    assert.equal(otherTag.total, 1);
    assert.equal(otherTag.papers[0].id, 'paper-1');

    const freeText = service.searchPapers({ query: 'visiontag' });
    assert.equal(freeText.total, 1);
    assert.equal(freeText.papers[0].id, 'paper-2');
  } finally {
    cleanupDir(dataDir);
  }
});

test('search_notes honors PAPERQUAY_MCP_EMBEDDING=off case-insensitively with whitespace', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-embed-off-'));
  const previous = process.env.PAPERQUAY_MCP_EMBEDDING;
  try {
    process.env.PAPERQUAY_MCP_EMBEDDING = ' OFF ';
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    const result = service.searchNotes({ query: 'transformer', mode: 'hybrid' });
    assert.equal(result.retrievalMode, 'keyword');
    assert.match(String(result.warning ?? ''), /关键词检索/);
  } finally {
    if (previous === undefined) delete process.env.PAPERQUAY_MCP_EMBEDDING;
    else process.env.PAPERQUAY_MCP_EMBEDDING = previous;
    cleanupDir(dataDir);
  }
});


test('unknown arguments are detected only on plain objects', () => {
  assert.deepEqual(detectUnknownArguments('get_paper_outline', { paperId: 'p1', typo: true }), ['typo']);
  for (const value of [null, [], 'oops', new Date()]) {
    assert.deepEqual(detectUnknownArguments('get_paper_outline', value), []);
  }
  assert.deepEqual(detectUnknownArguments('get_paper_brief', { outlineLimit: 200, outlineMaxDepth: 3, includeAiSummary: false }), []);
});

test('tools/call rejects unknown parameters before dispatch and includes spelling suggestions', async () => {
  const { service, calls } = createFakeService({ getPaperOutline: () => ({ ok: true }) });
  const response = await callMessage(service, { id: 1, method: 'tools/call', params: {
    name: 'get_paper_outline', arguments: { paperId: 'p1', fromYear: 2000 },
  } });
  const result = response.results[0].result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /INVALID_ARGUMENTS/);
  const envelope = parseStructuredErrorText(result.content[0].text);
  assert.equal(envelope.errorCode, 'INVALID_ARGUMENTS');
  assert.deepEqual(envelope.details.unknownKeys, ['fromYear']);
  assert.ok(envelope.details.suggestions.fromYear.includes('maxDepth') === false);
  assert.equal(calls.length, 0, 'invalid arguments must not invoke the handler');
});

test('invalid arguments preserve structured error semantics for image tools', async () => {
  const { service } = createFakeService({ readPaperFigure: () => ({ found: true, base64: 'AAAA' }) });
  const response = await callMessage(service, { id: 1, method: 'tools/call', params: {
    name: 'read_paper_figure', arguments: { paperId: 'p1', typo: 1 },
  } });
  assert.equal(response.results[0].result.isError, true);
  assert.match(response.results[0].result.content[0].text, /INVALID_ARGUMENTS/);
});

test('update_paper still rejects unknown fields through tools/call', async () => {
  const dataDir = setupLibraryFixture();
  try {
    const service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });
    assert.throws(() => service.updatePaper({ paperId: 'paper-1', title: 'Changed', typo: true }), /unknown|unsupported/i);
    const response = await callMessage(service, { id: 1, method: 'tools/call', params: {
      name: 'update_paper', arguments: { paperId: 'paper-1', title: 'Changed', typo: true },
    } });
    assert.equal(response.results[0].result.isError, true);
    assert.match(response.results[0].result.content[0].text, /unknown|unsupported/i);
    const db = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT title FROM papers WHERE id = ?').get('paper-1').title, 'Attention Is All You Need');
    } finally {
      db.close();
    }
  } finally { cleanupDir(dataDir); }
});

test('update_paper accepts boolean ragEnabled and rejects non-boolean values through tools/call', async () => {
  const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');
  const dataDir = mkdtempSync(path.join(tmpdir(), 'paperquay-mcp-contract-rag-'));
  const store = createLibraryStore({ dataDir, libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite') });
  const library = store.load();
  library.papers.push({
    id: 'paper-1',
    title: 'Attention Is All You Need',
    titleZh: null,
    year: '2017',
    publication: 'NeurIPS',
    doi: '10.1000/transformer',
    url: null,
    abstractText: null,
    keywords: [],
    importedAt: 1,
    updatedAt: 1,
    lastReadAt: null,
    readingProgress: 0,
    isFavorite: false,
    userNote: null,
    aiSummary: null,
    citation: null,
    source: 'local',
    sortOrder: 0,
    authors: [],
    tags: [],
    categoryIds: [],
    attachments: [],
  });
  store.save(library);
  store.close();

  let service: any = null;
  try {
    service = new PaperQuayKnowledgeService({ dataDir, isAppRunning: () => false });

    const invalidString = await callMessage(service, {
      id: 10,
      method: 'tools/call',
      params: { name: 'update_paper', arguments: { paperId: 'paper-1', ragEnabled: 'false' } },
    });
    assert.equal(invalidString.results[0].result.isError, true);
    assert.equal(parseStructuredErrorText(invalidString.results[0].result.content[0].text).errorCode, 'INVALID_ARGUMENTS');

    const invalidNull = await callMessage(service, {
      id: 11,
      method: 'tools/call',
      params: { name: 'update_paper', arguments: { paperId: 'paper-1', ragEnabled: null } },
    });
    assert.equal(invalidNull.results[0].result.isError, true);
    assert.equal(parseStructuredErrorText(invalidNull.results[0].result.content[0].text).errorCode, 'INVALID_ARGUMENTS');

    const disabled = await callMessage(service, {
      id: 12,
      method: 'tools/call',
      params: { name: 'update_paper', arguments: { paperId: 'paper-1', ragEnabled: false } },
    });
    assert.equal(disabled.results[0].result.isError, false);
    const parsedDisabled = JSON.parse(disabled.results[0].result.content[0].text);
    assert.equal(parsedDisabled.paper.ragEnabled, false);

    const db = new DatabaseSync(path.join(dataDir, 'paperquay-library.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT rag_enabled FROM papers WHERE id = ?').get('paper-1').rag_enabled, 0);
    } finally {
      db.close();
    }

    const enabled = await callMessage(service, {
      id: 13,
      method: 'tools/call',
      params: { name: 'update_paper', arguments: { paperId: 'paper-1', ragEnabled: true } },
    });
    assert.equal(enabled.results[0].result.isError, false);
    assert.equal(JSON.parse(enabled.results[0].result.content[0].text).paper.ragEnabled, true);
  } finally {
    service?.close();
    cleanupDir(dataDir);
  }
});


test('prompts/list exposes all seven registered prompts', async () => {
  const { service } = createFakeService();
  const response = await callMessage(service, { jsonrpc: '2.0', id: 900, method: 'prompts/list' });
  assert.equal(response.errors.length, 0);
  assert.deepEqual(response.results[0].result.prompts.map((prompt: any) => prompt.name), PROMPTS.map((prompt: any) => prompt.name));
  assert.equal(PROMPTS.length, 7);
});

test('prompts/get renders each prompt and rejects missing, unknown, or extra arguments', async () => {
  const { service } = createFakeService();
  for (const prompt of PROMPTS as any[]) {
    const args = Object.fromEntries(prompt.arguments.map((arg: any) => [arg.name, arg.name === 'paperIds' ? ['p1'] : arg.name === 'saveToNote' ? 'true' : 'example']));
    const response = await callMessage(service, { jsonrpc: '2.0', id: `prompt-${prompt.name}`, method: 'prompts/get', params: { name: prompt.name, arguments: args } });
    assert.equal(response.errors.length, 0, prompt.name);
    assert.equal(response.results[0].result.messages[0].content.type, 'text');
    assert.match(response.results[0].result.messages[0].content.text, /locatorState|页码|证据/);
  }
  for (const prompt of PROMPTS as any[]) {
    const required = prompt.arguments.find((arg: any) => arg.required);
    const response = await callMessage(service, { jsonrpc: '2.0', id: `missing-${prompt.name}`, method: 'prompts/get', params: { name: prompt.name, arguments: {} } });
    assert.equal(response.errors[0]?.code, -32602, required.name);
  }
  const unknown = await callMessage(service, { jsonrpc: '2.0', id: 920, method: 'prompts/get', params: { name: 'paperquay_not_real' } });
  assert.equal(unknown.errors[0]?.code, -32602);
  const extra = await callMessage(service, { jsonrpc: '2.0', id: 921, method: 'prompts/get', params: { name: 'paperquay_xray_paper', arguments: { paperId: 'p1', surprise: 'x' } } });
  assert.equal(extra.errors[0]?.code, -32602);
});

test('initialize declares prompts capability', async () => {
  const { service } = createFakeService();
  const response = await callMessage(service, { jsonrpc: '2.0', id: 930, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.deepEqual(response.results[0].result.capabilities.prompts, { listChanged: false });
});
