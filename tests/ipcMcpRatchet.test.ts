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
  CORE_PROFILE_TOOL_NAMES,
  PROMPTS,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  TOOL_ANNOTATIONS,
  TOOLS,
  buildServerInstructions,
  createToolHandlers,
  getToolsForProfile,
  handleMessage,
  readResource,
} = require('../electron/mcp/mcpTools.cjs');
const {
  MCP_ONLY_PARAM_NAMES,
  buildUnifiedCatalog,
} = require('../electron/core/buildUnifiedCatalog.cjs');
const { runCli } = require('../electron/cli/cliAdapter.cjs');
const { PaperQuayKnowledgeService } = require('../electron/mcp/knowledgeMcpService.cjs');
const { createLibraryStore } = require('../electron/backend/libraryStore.cjs');

function createScratchDir(prefix: string): string {
  const scratchRoot = path.join(repoRoot, '.tmp-work');
  fs.mkdirSync(scratchRoot, { recursive: true });
  return fs.mkdtempSync(path.join(scratchRoot, prefix));
}

function createMemoryWriter() {
  let buffer = '';
  return {
    write(chunk: string) {
      buffer += String(chunk);
    },
    text() {
      return buffer;
    },
  };
}

async function sendRpc(
  service: unknown,
  message: Record<string, unknown>,
  profile?: 'full' | 'core',
): Promise<{ result?: any; error?: any }> {
  let result: any;
  let error: any;
  await handleMessage({
    service,
    message,
    profile,
    sendResult: (_id: unknown, payload: unknown) => {
      result = payload;
    },
    sendError: (_id: unknown, code: number, msg: string, data?: unknown) => {
      error = { code, message: msg, data };
    },
  });
  return { result, error };
}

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

  assert.equal(TOOLS.length, 105, 'MCP TOOLS registry must contain exactly 105 tools');

  // Every write tool must declare allowWhileAppRunning; no read-only tool may declare it.
  let readOnlyCount = 0;
  let writeCount = 0;
  for (const tool of TOOLS) {
    const isReadOnly = TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true;
    const hasAllowFlag = Boolean(tool.inputSchema?.properties?.allowWhileAppRunning);
    if (isReadOnly) {
      readOnlyCount += 1;
      assert.equal(hasAllowFlag, false, `Read-only tool "${tool.name}" must not accept allowWhileAppRunning`);
    } else {
      writeCount += 1;
      assert.equal(hasAllowFlag, true, `Write tool "${tool.name}" must declare allowWhileAppRunning`);
    }
  }
  assert.equal(readOnlyCount, 52, 'Expected exactly 52 read-only MCP tools');
  assert.equal(writeCount, 53, 'Expected exactly 53 write MCP tools');
});

test('Operation Catalog <-> MCP <-> CLI tri-party ratchet: 105 operations, unique IDs/paths, and no MCP-only CLI flags', async () => {
  const catalog = buildUnifiedCatalog();
  const operations = catalog.list();
  const mcpToolNames = TOOLS.map((tool: { name: string }) => tool.name).sort();

  assert.equal(catalog.size, 105, 'Unified Operation Catalog must dynamically take over all 105 tools');
  assert.equal(catalog.size, TOOLS.length, 'Catalog size must equal registered MCP TOOLS length');
  assert.equal(catalog.listReadOnly().length, 52, 'Catalog must expose 52 read-only operations');
  assert.equal(catalog.listWrite().length, 53, 'Catalog must expose 53 write operations');

  const catalogMcpNames = operations.map((op: any) => op.mcpMeta.name).sort();
  assert.deepEqual(catalogMcpNames, mcpToolNames, 'Catalog MCP tool names must match mcpTools.TOOLS');

  const seenOpIds = new Set<string>();
  const seenCliPaths = new Set<string>();
  const forbiddenFlagNames = new Set(
    MCP_ONLY_PARAM_NAMES.flatMap((name: string) => [
      name,
      name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase(),
    ]),
  );

  for (const op of operations) {
    assert.equal(seenOpIds.has(op.operationId), false, `Duplicate operationId: ${op.operationId}`);
    seenOpIds.add(op.operationId);

    const cliPathKey = op.cliMeta.path.join(' ');
    assert.ok(cliPathKey.length > 0, `Operation ${op.operationId} must declare a non-empty cliMeta.path`);
    assert.equal(seenCliPaths.has(cliPathKey), false, `Duplicate cliMeta.path: ${cliPathKey}`);
    seenCliPaths.add(cliPathKey);

    assert.equal(catalog.get(op.operationId)?.mcpMeta.name, op.mcpMeta.name);
    assert.equal(catalog.getByMcpName(op.mcpMeta.name)?.operationId, op.operationId);
    assert.equal(catalog.getByCliPath(op.cliMeta.path)?.operationId, op.operationId);

    const expectedReadOnly = TOOL_ANNOTATIONS[op.mcpMeta.name]?.readOnlyHint === true;
    assert.equal(op.readOnly, expectedReadOnly, `Catalog readOnly mismatch for ${op.mcpMeta.name}`);
    if (expectedReadOnly) {
      assert.equal(op.writeClass, 'read', `Read-only op ${op.operationId} must have writeClass "read"`);
    } else {
      assert.ok(
        op.writeClass === 'A' || op.writeClass === 'B' || op.writeClass === 'C',
        `Write op ${op.operationId} must have writeClass A/B/C, got ${String(op.writeClass)}`,
      );
    }

    const schemaProps = op.inputSchema?.properties ?? {};
    const schemaRequired = Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : [];
    for (const forbidden of MCP_ONLY_PARAM_NAMES) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(schemaProps, forbidden),
        false,
        `CLI schema for ${op.operationId} must not expose MCP-only param "${forbidden}"`,
      );
      assert.equal(
        schemaRequired.includes(forbidden),
        false,
        `CLI schema required[] for ${op.operationId} must not require "${forbidden}"`,
      );
    }

    const flags = Array.isArray(op.cliMeta.flags) ? op.cliMeta.flags : [];
    for (const flag of flags) {
      assert.equal(
        forbiddenFlagNames.has(flag.name) || forbiddenFlagNames.has(flag.paramName),
        false,
        `CLI flags for ${op.operationId} must not expose MCP-only parameter "${flag.paramName || flag.name}"`,
      );
    }
  }

  // Verify `pq list-commands --json` projects the exact same 105 operations.
  const listStdout = createMemoryWriter();
  const listStderr = createMemoryWriter();
  const listRes = await runCli(['list-commands', '--json'], {
    catalog,
    stdout: listStdout,
    stderr: listStderr,
  });
  assert.equal(listRes.exitCode, 0, listStderr.text());
  const listPayload = JSON.parse(listStdout.text());
  assert.equal(listPayload.ok, true);
  assert.equal(listPayload.data.count, 105);
  assert.deepEqual(
    listPayload.data.commands.map((entry: any) => entry.operationId).sort(),
    [...seenOpIds].sort(),
    'CLI list-commands operationIds must match Operation Catalog',
  );
  assert.deepEqual(
    listPayload.data.commands.map((entry: any) => entry.mcpTool).sort(),
    mcpToolNames,
    'CLI list-commands mcpTool names must match MCP TOOLS',
  );
  assert.deepEqual(
    listPayload.data.commands.map((entry: any) => entry.command).sort(),
    [...seenCliPaths].sort(),
    'CLI list-commands command paths must match Operation Catalog',
  );

  // Verify CLI rejects MCP-only flag `--allow-while-app-running` with INVALID_ARGS (exit code 2).
  const rejectStdout = createMemoryWriter();
  const rejectStderr = createMemoryWriter();
  const rejectRes = await runCli(
    ['note', 'create', '--title', 'Test', '--allow-while-app-running', '--json'],
    {
      catalog,
      stdout: rejectStdout,
      stderr: rejectStderr,
    },
  );
  assert.equal(rejectRes.exitCode, 2, 'CLI must reject --allow-while-app-running with exit code 2');
  const rejectPayload = JSON.parse(rejectStdout.text());
  assert.equal(rejectPayload.ok, false);
  assert.equal(rejectPayload.error?.code, 'INVALID_ARGS');
});

test('MCP dual profile ratchet: full = 105 (52 RO / 53 W), core = 21 (14 RO / 7 W), and core instructions never reference pruned tools', async () => {
  const catalog = buildUnifiedCatalog();
  const prevProfile = process.env.PAPERQUAY_MCP_PROFILE;
  const dummyService = {
    isAutonomousParallelWriteEnabled: () => false,
    pdfRebuildRunner: null,
  };

  try {
    // 1. Full profile (explicit + default)
    delete process.env.PAPERQUAY_MCP_PROFILE;
    const defaultTools = getToolsForProfile();
    assert.equal(defaultTools.length, 105);

    process.env.PAPERQUAY_MCP_PROFILE = 'full';
    const fullTools = getToolsForProfile('full');
    const fullRo = fullTools.filter((t: any) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint === true);
    const fullW = fullTools.filter((t: any) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint !== true);
    assert.equal(fullTools.length, 105);
    assert.equal(fullRo.length, 52);
    assert.equal(fullW.length, 53);

    const fullSummary = catalog.summarizeProfile('full');
    assert.equal(fullSummary.toolCount, 105);
    assert.equal(fullSummary.readOnlyCount, 52);
    assert.equal(fullSummary.writeCount, 53);
    assert.deepEqual(
      fullTools.map((t: any) => t.name).sort(),
      [...fullSummary.toolNames].sort(),
    );

    const fullListRpc = await sendRpc(dummyService, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'full');
    assert.equal(fullListRpc.error, undefined);
    assert.equal(fullListRpc.result.tools.length, 105);

    const fullCaps = JSON.parse(readResource(dummyService, 'paperquay://server/capabilities', { profile: 'full' }).text);
    assert.equal(fullCaps.profile, 'full');
    assert.equal(fullCaps.toolCount, 105);
    assert.equal(fullCaps.toolNamesHash, fullSummary.toolNamesHash);

    // 2. Core profile
    process.env.PAPERQUAY_MCP_PROFILE = 'core';
    const coreTools = getToolsForProfile('core');
    const coreRo = coreTools.filter((t: any) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint === true);
    const coreW = coreTools.filter((t: any) => TOOL_ANNOTATIONS[t.name]?.readOnlyHint !== true);
    assert.equal(coreTools.length, 21);
    assert.equal(coreRo.length, 14);
    assert.equal(coreW.length, 7);

    const coreSummary = catalog.summarizeProfile('core');
    assert.equal(coreSummary.toolCount, 21);
    assert.equal(coreSummary.readOnlyCount, 14);
    assert.equal(coreSummary.writeCount, 7);
    assert.deepEqual(
      coreTools.map((t: any) => t.name).sort(),
      [...CORE_PROFILE_TOOL_NAMES].sort(),
    );
    assert.deepEqual(
      coreTools.map((t: any) => t.name).sort(),
      [...coreSummary.toolNames].sort(),
    );

    const coreListRpc = await sendRpc(dummyService, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'core');
    assert.equal(coreListRpc.error, undefined);
    assert.equal(coreListRpc.result.tools.length, 21);

    const coreInitRpc = await sendRpc(
      dummyService,
      { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      'core',
    );
    assert.equal(coreInitRpc.error, undefined);
    const coreInstructions = String(coreInitRpc.result?.instructions || '');
    assert.ok(coreInstructions.includes('profile: core'), 'core initialize instructions must report core profile');
    assert.ok(
      coreInstructions.includes('21 tools: 14 read-only / 7 write'),
      `core initialize instructions must report 21 (14/7) counts, got: ${coreInstructions}`,
    );

    const coreSet = new Set<string>(CORE_PROFILE_TOOL_NAMES);
    const prunedTools = TOOLS.map((t: any) => t.name).filter((name: string) => !coreSet.has(name));
    assert.equal(prunedTools.length, 84);
    const directCoreInstructions = buildServerInstructions({ profile: 'core', service: dummyService });
    for (const prunedTool of prunedTools) {
      const pattern = new RegExp(`\\b${prunedTool}\\b`);
      assert.equal(
        pattern.test(coreInstructions),
        false,
        `core initialize instructions must never reference pruned tool "${prunedTool}"`,
      );
      assert.equal(
        pattern.test(directCoreInstructions),
        false,
        `buildServerInstructions(core) must never reference pruned tool "${prunedTool}"`,
      );
    }

    const prunedCallRpc = await sendRpc(
      dummyService,
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'export_backup', arguments: {} } },
      'core',
    );
    assert.equal(prunedCallRpc.result?.isError, true);
    assert.match(String(prunedCallRpc.result?.content?.[0]?.text || ''), /TOOL_NOT_IN_PROFILE/);

    const coreCaps = JSON.parse(readResource(dummyService, 'paperquay://server/capabilities', { profile: 'core' }).text);
    assert.equal(coreCaps.profile, 'core');
    assert.equal(coreCaps.toolCount, 21);
    assert.equal(coreCaps.toolNamesHash, coreSummary.toolNamesHash);
  } finally {
    if (prevProfile === undefined) {
      delete process.env.PAPERQUAY_MCP_PROFILE;
    } else {
      process.env.PAPERQUAY_MCP_PROFILE = prevProfile;
    }
  }
});

test('MCP dual write-mode ratchet: strict default vs autonomous parallel (PAPERQUAY_MCP_ALLOW_PARALLEL=1) with hard red lines', () => {
  const scratchParent = createScratchDir('pq-write-mode-ratchet-');
  const dataDir = path.join(scratchParent, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const prevAllowParallel = process.env.PAPERQUAY_MCP_ALLOW_PARALLEL;
  const prevMcpWrite = process.env.PAPERQUAY_MCP_WRITE;

  const store = createLibraryStore({
    dataDir,
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
  });
  store.close();

  const service = new PaperQuayKnowledgeService({
    dataDir,
    isAppRunning: () => true,
  });

  try {
    delete process.env.PAPERQUAY_MCP_ALLOW_PARALLEL;
    delete process.env.PAPERQUAY_MCP_WRITE;

    // 1. Default strict mode: APP_RUNNING_WRITE_BLOCKED without allowWhileAppRunning, and version checks enforced
    assert.equal(service.isAutonomousParallelWriteEnabled(), false);
    assert.throws(
      () => service.assertWritable(false),
      (err: any) => err?.code === 'APP_RUNNING_WRITE_BLOCKED',
    );
    assert.throws(
      () => service.createNote({ title: 'Strict Blocked', content: 'blocked' }),
      (err: any) => err?.code === 'APP_RUNNING_WRITE_BLOCKED' || /正在运行，已拒绝写入/.test(String(err?.message || '')),
    );

    const strictGuard = service.assertWritable(true);
    assert.equal(strictGuard.parallelMode, 'strict');
    assert.equal(strictGuard.requireVersion, true);

    const createdChecked = service.createNote({
      title: 'Strict Checked Note',
      content: 'initial body',
      allowWhileAppRunning: true,
    });
    assert.ok(createdChecked?.note?.id);

    // Updating without expectedUpdatedAt while app is running must still be rejected in strict mode.
    assert.throws(
      () => service.updateNote({
        noteId: createdChecked.note.id,
        title: 'Missing Version Update',
        allowWhileAppRunning: true,
      }),
      /expectedUpdatedAt|版本|NOTE_CONFLICT/i,
    );

    // 2. Autonomous parallel mode (PAPERQUAY_MCP_ALLOW_PARALLEL=1): Class A allowed without allowWhileAppRunning
    process.env.PAPERQUAY_MCP_ALLOW_PARALLEL = '1';
    assert.equal(service.isAutonomousParallelWriteEnabled(), true);

    const autoGuardA = service.assertWritable(false, { writeClass: 'A' });
    assert.equal(autoGuardA.parallelMode, 'autonomous');
    assert.equal(autoGuardA.writeClass, 'A');
    assert.equal(autoGuardA.requireVersion, false);

    const createdAuto = service.createNote({
      title: 'Autonomous Class A Note',
      content: 'written in autonomous parallel mode',
    });
    assert.ok(createdAuto?.note?.id);

    // 3. Hard red line #1: PAPERQUAY_MCP_WRITE=off strictly blocks even in autonomous parallel mode
    process.env.PAPERQUAY_MCP_WRITE = 'off';
    assert.throws(
      () => service.assertWritable(false, { writeClass: 'A' }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => service.assertWritable(true, { writeClass: 'A' }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED',
    );
    assert.throws(
      () => service.createNote({ title: 'Blocked ReadOnly Env', content: 'x', allowWhileAppRunning: true }),
      (err: any) => err?.code === 'MCP_WRITE_DISABLED' || /PAPERQUAY_MCP_WRITE=off/.test(String(err?.message || '')),
    );
    delete process.env.PAPERQUAY_MCP_WRITE;

    // 4. Hard red line #2: BACKUP_RESTORE_PENDING strictly blocks even in autonomous parallel mode
    const pendingRestoreDir = path.join(scratchParent, 'PaperQuay-restore');
    fs.mkdirSync(pendingRestoreDir, { recursive: true });
    fs.writeFileSync(path.join(pendingRestoreDir, 'pending.json'), JSON.stringify({ pending: true }));

    assert.throws(
      () => service.assertWritable(false, { writeClass: 'A' }),
      (err: any) => err?.code === 'BACKUP_RESTORE_PENDING',
    );
    assert.throws(
      () => service.assertWritable(true, { writeClass: 'A' }),
      (err: any) => err?.code === 'BACKUP_RESTORE_PENDING',
    );
    assert.throws(
      () => service.createNote({ title: 'Blocked Pending Restore', content: 'x', allowWhileAppRunning: true }),
      (err: any) => err?.code === 'BACKUP_RESTORE_PENDING' || /backup restore is pending/i.test(String(err?.message || '')),
    );
  } finally {
    if (prevAllowParallel === undefined) {
      delete process.env.PAPERQUAY_MCP_ALLOW_PARALLEL;
    } else {
      process.env.PAPERQUAY_MCP_ALLOW_PARALLEL = prevAllowParallel;
    }
    if (prevMcpWrite === undefined) {
      delete process.env.PAPERQUAY_MCP_WRITE;
    } else {
      process.env.PAPERQUAY_MCP_WRITE = prevMcpWrite;
    }
    service.close();
    fs.rmSync(scratchParent, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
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
