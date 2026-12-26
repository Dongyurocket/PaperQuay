import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');

const { createBackend } = require('../electron/backend.cjs');
const { RENDERER_ALLOWED_COMMANDS } = require('../electron/ipcAllowlist.cjs');
const { GRAPH_INVALIDATING_COMMANDS } = require('../electron/backend/graphSnapshotCache.cjs');
const { RAG_INDEX_WRITE_COMMANDS } = require('../electron/backend/ragMembership.cjs');
const {
  PROMPTS,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  TOOL_ANNOTATIONS,
  TOOLS,
  createToolHandlers,
} = require('../electron/mcp/mcpTools.cjs');

test('IPC bidirectional ratchet: RENDERER_ALLOWED_COMMANDS matches createBackend() registered commands', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-ipc-ratchet-'));
  const prevInProcess = process.env.PAPERQUAY_RAG_INPROCESS;
  process.env.PAPERQUAY_RAG_INPROCESS = '1';
  const fakeApp = {
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    getPath: (name: string) => {
      if (name === 'userData') return tmpRoot;
      if (name === 'temp') return tmpRoot;
      return tmpRoot;
    },
  };
  const backend = createBackend({
    app: fakeApp,
    shutdownBackend: async () => undefined,
  });

  try {
    const mainSource = fs.readFileSync(path.join(repoRoot, 'electron', 'main.cjs'), 'utf8');
    const mainHandledCommands = ['clipboard_read_text', 'clipboard_write_text'];
    for (const cmd of mainHandledCommands) {
      assert.ok(
        mainSource.includes(`'${cmd}'`),
        `Expected electron/main.cjs to handle main-only IPC command "${cmd}"`,
      );
    }

    const registered = new Set<string>([
      ...backend.listRegisteredCommands(),
      ...mainHandledCommands,
    ]);
    const allowlisted = new Set<string>(RENDERER_ALLOWED_COMMANDS);

    const { COMMAND_SCHEMAS } = require('../electron/ipcCommandManifest.cjs');
    const MAX_UNTYPED_IPC_COMMANDS = 0;
    assert.equal([...registered].filter((name) => !COMMAND_SCHEMAS[name]?.args).length, MAX_UNTYPED_IPC_COMMANDS);
    const allowlistedButUnregistered = [...allowlisted].filter((cmd) => !registered.has(cmd)).sort();
    const registeredButNotAllowlisted = [...registered].filter((cmd) => !allowlisted.has(cmd)).sort();

    assert.deepEqual(
      allowlistedButUnregistered,
      [],
      `Commands in electron/ipcAllowlist.cjs missing from createBackend().commands: ${allowlistedButUnregistered.join(', ')}`,
    );
    assert.deepEqual(
      registeredButNotAllowlisted,
      [],
      `Commands registered in createBackend().commands missing from electron/ipcAllowlist.cjs: ${registeredButNotAllowlisted.join(', ')}`,
    );

    const staleGraphInvalidators = [...GRAPH_INVALIDATING_COMMANDS].filter((cmd) => !registered.has(cmd)).sort();
    assert.deepEqual(
      staleGraphInvalidators,
      [],
      `GRAPH_INVALIDATING_COMMANDS contains unknown command name(s): ${staleGraphInvalidators.join(', ')}`,
    );

    const locked = [...registered].filter((name) => COMMAND_SCHEMAS[name]?.ragLock === 'index');
    assert.deepEqual(locked.sort(), [...RAG_INDEX_WRITE_COMMANDS].sort());
    const staleRagWriteGuards = [...RAG_INDEX_WRITE_COMMANDS].filter((cmd) => !registered.has(cmd)).sort();
    assert.deepEqual(
      staleRagWriteGuards,
      [],
      `RAG_INDEX_WRITE_COMMANDS contains unknown command name(s): ${staleRagWriteGuards.join(', ')}`,
    );
  } finally {
    if (prevInProcess === undefined) {
      delete process.env.PAPERQUAY_RAG_INPROCESS;
    } else {
      process.env.PAPERQUAY_RAG_INPROCESS = prevInProcess;
    }
    try {
      await backend.shutdown({ timeoutMs: 1000 });
    } catch {}
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('MCP tri-table ratchet: TOOLS, TOOL_ANNOTATIONS, and createToolHandlers keys are strictly identical', () => {
  const toolNames = TOOLS.map((tool: { name: string }) => tool.name).sort();
  const annotationNames = Object.keys(TOOL_ANNOTATIONS).sort();
  const dummyService = new Proxy({}, { get: () => () => null });
  const handlerNames = Object.keys(createToolHandlers(dummyService)).sort();

  assert.deepEqual(
    annotationNames,
    toolNames,
    'TOOL_ANNOTATIONS keys in electron/mcp/mcpTools.cjs must exactly match TOOLS',
  );
  assert.deepEqual(
    handlerNames,
    toolNames,
    'createToolHandlers keys in electron/mcp/mcpTools.cjs must exactly match TOOLS',
  );

  // Every write tool must declare allowWhileAppRunning; no read-only tool may declare it.
  for (const tool of TOOLS) {
    const isReadOnly = TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true;
    const hasAllowFlag = Boolean(tool.inputSchema?.properties?.allowWhileAppRunning);
    if (isReadOnly) {
      assert.equal(hasAllowFlag, false, `Read-only tool "${tool.name}" must not accept allowWhileAppRunning`);
    } else {
      assert.equal(hasAllowFlag, true, `Write tool "${tool.name}" must declare allowWhileAppRunning`);
    }
  }
});

test('MCP Resources and Prompts are completely documented in living docs', () => {
  const integrationDoc = fs.readFileSync(path.join(repoRoot, 'docs', 'MCP_AGENT_INTEGRATION.md'), 'utf8');
  const flowDoc = fs.readFileSync(path.join(repoRoot, 'docs', 'architecture', 'mcp-agent-flow.md'), 'utf8');

  for (const resource of RESOURCE_LIST) {
    assert.ok(integrationDoc.includes(resource.uri), `docs/MCP_AGENT_INTEGRATION.md missing resource ${resource.uri}`);
    assert.ok(flowDoc.includes(resource.uri), `docs/architecture/mcp-agent-flow.md missing resource ${resource.uri}`);
  }
  for (const template of RESOURCE_TEMPLATES) {
    assert.ok(integrationDoc.includes(template.uriTemplate), `docs/MCP_AGENT_INTEGRATION.md missing resource template ${template.uriTemplate}`);
    assert.ok(flowDoc.includes(template.uriTemplate), `docs/architecture/mcp-agent-flow.md missing resource template ${template.uriTemplate}`);
  }
  for (const prompt of PROMPTS) {
    assert.ok(integrationDoc.includes(prompt.name), `docs/MCP_AGENT_INTEGRATION.md missing prompt ${prompt.name}`);
    assert.ok(flowDoc.includes(prompt.name), `docs/architecture/mcp-agent-flow.md missing prompt ${prompt.name}`);
  }
});

test('preview_pdf_filename_normalization uses strict read-only SQLite connection without opening writable store', () => {
  const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pq-pdf-naming-ro-'));
  try {
    const service = new PaperQuayKnowledgeService({ dataDir: tmpRoot, isAppRunning: () => false });
    let writableStoreOpened = false;
    service.getLibraryStore = () => {
      writableStoreOpened = true;
      throw new Error('read-only preview must not open writable libraryStore');
    };
    const preview = service.previewPdfFilenameNormalization({});
    assert.equal(writableStoreOpened, false);
    assert.equal(preview.totalOperations, 0);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'paperquay-library.sqlite')),
      false,
      'read-only preview must not create a new SQLite file in an empty dataDir',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  }
});
