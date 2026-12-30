import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  CLI_EXIT_CODES,
  MCP_PROFILES,
  PROGRESS_EVENT_TYPES,
  WRITE_CLASSES,
  buildProfileManifestSummary,
  createOperationCatalog,
  createOperationError,
  createProgressEvent,
  defineOperation,
  resolveCliExitCode,
} = require('../electron/core/operationCatalog.cjs');

function makeSampleOps() {
  const readOp = defineOperation({
    operationId: 'rag.index_status',
    domain: 'rag',
    readOnly: true,
    writeClass: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        paperIds: { type: 'array', items: { type: 'string' } },
      },
    },
    mcpMeta: {
      name: 'list_rag_index_statuses',
      description: 'List RAG index statuses for papers.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['index', 'status'],
      summary: 'List RAG index statuses',
      flags: [{ name: 'status', type: 'string' }],
      supportsJsonl: false,
    },
    handler: async (_ctx: any, input: any) => ({ ok: true, input }),
  });

  const writeOp = defineOperation({
    operationId: 'rag.index_papers',
    domain: 'rag',
    readOnly: false,
    writeClass: 'A',
    inputSchema: {
      type: 'object',
      properties: {
        indexMode: { type: 'string', enum: ['auto', 'lexical', 'hybrid'] },
      },
    },
    mcpMeta: {
      name: 'index_papers',
      description: 'Index one or more papers into local RAG.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['index', 'run'],
      summary: 'Run batch RAG indexing',
      positionals: [{ name: 'paperIds', variadic: true }],
      flags: [{ name: 'mode', type: 'string', default: 'auto' }],
      supportsJsonl: true,
    },
    validator: (input: any) => ({
      indexMode: input?.indexMode ?? 'auto',
    }),
    handler: async (ctx: any, input: any) => {
      ctx.onProgress?.(createProgressEvent('progress', { completed: 1, total: 1 }));
      return { indexed: true, mode: input.indexMode };
    },
  });

  const fullOnlyOp = defineOperation({
    operationId: 'storage.reclaim',
    domain: 'storage',
    readOnly: false,
    writeClass: 'C',
    inputSchema: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
    mcpMeta: {
      name: 'reclaim_storage',
      description: 'Reclaim orphan storage artifacts.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      profiles: ['full'],
    },
    cliMeta: {
      path: ['storage', 'reclaim'],
      summary: 'Reclaim orphan storage',
      supportsJsonl: true,
    },
    handler: async () => ({ reclaimed: 0 }),
  });

  return { readOp, writeOp, fullOnlyOp };
}

test('defineOperation validates readOnly/writeClass consistency and metadata invariants', () => {
  assert.deepEqual([...WRITE_CLASSES], ['read', 'A', 'B', 'C']);
  assert.deepEqual([...MCP_PROFILES], ['full', 'core']);
  assert.deepEqual([...PROGRESS_EVENT_TYPES], ['started', 'progress', 'result', 'error']);

  const { readOp, writeOp } = makeSampleOps();
  assert.equal(readOp.operationId, 'rag.index_status');
  assert.equal(readOp.readOnly, true);
  assert.equal(readOp.writeClass, 'read');
  assert.deepEqual([...readOp.cliMeta.path], ['index', 'status']);
  assert.equal(writeOp.cliMeta.supportsJsonl, true);
  assert.equal(Object.isFrozen(readOp), true);

  // readOnly=true cannot use writeClass='A'
  assert.throws(
    () =>
      defineOperation({
        ...readOp,
        writeClass: 'A',
      }),
    (err: any) => err?.code === 'INVALID_OPERATION_DEFINITION',
  );

  // readOnly=false cannot use writeClass='read'
  assert.throws(
    () =>
      defineOperation({
        ...writeOp,
        writeClass: 'read',
      }),
    (err: any) => err?.code === 'INVALID_OPERATION_DEFINITION',
  );

  // annotations.readOnlyHint mismatch is rejected
  assert.throws(
    () =>
      defineOperation({
        ...readOp,
        mcpMeta: {
          ...readOp.mcpMeta,
          annotations: { readOnlyHint: false },
        },
      }),
    (err: any) => err?.code === 'INVALID_OPERATION_DEFINITION',
  );

  // Invalid profile name is rejected
  assert.throws(
    () =>
      defineOperation({
        ...readOp,
        mcpMeta: {
          ...readOp.mcpMeta,
          profiles: ['unknown'],
        },
      }),
    (err: any) => err?.code === 'INVALID_OPERATION_DEFINITION',
  );
});

test('createOperationCatalog enforces unique operationId, MCP name, and CLI path and supports execution', async () => {
  const { readOp, writeOp, fullOnlyOp } = makeSampleOps();
  const catalog = createOperationCatalog([readOp, writeOp, fullOnlyOp]);

  assert.equal(catalog.size, 3);
  assert.equal(catalog.has('rag.index_status'), true);
  assert.equal(catalog.get('rag.index_papers')?.mcpMeta.name, 'index_papers');
  assert.equal(catalog.getByMcpName('reclaim_storage')?.operationId, 'storage.reclaim');
  assert.equal(catalog.getByCliPath(['index', 'run'])?.operationId, 'rag.index_papers');
  assert.equal(catalog.getByCliPath('index status')?.operationId, 'rag.index_status');
  assert.equal(catalog.listByDomain('rag').length, 2);
  assert.equal(catalog.listReadOnly().length, 1);
  assert.equal(catalog.listWrite().length, 2);
  assert.equal(catalog.listByProfile('core').length, 2);
  assert.equal(catalog.listByProfile('full').length, 3);

  // Duplicate operationId
  assert.throws(
    () =>
      createOperationCatalog([
        readOp,
        {
          ...readOp,
          mcpMeta: { ...readOp.mcpMeta, name: 'other_mcp_name' },
          cliMeta: { ...readOp.cliMeta, path: ['other', 'path'] },
        },
      ]),
    (err: any) => err?.code === 'DUPLICATE_OPERATION_ID',
  );

  // Duplicate MCP tool name
  assert.throws(
    () =>
      createOperationCatalog([
        readOp,
        {
          ...readOp,
          operationId: 'rag.index_status_dup',
          cliMeta: { ...readOp.cliMeta, path: ['other', 'path'] },
        },
      ]),
    (err: any) => err?.code === 'DUPLICATE_MCP_TOOL_NAME',
  );

  // Duplicate CLI path
  assert.throws(
    () =>
      createOperationCatalog([
        readOp,
        {
          ...readOp,
          operationId: 'rag.index_status_dup',
          mcpMeta: { ...readOp.mcpMeta, name: 'other_mcp_name' },
        },
      ]),
    (err: any) => err?.code === 'DUPLICATE_CLI_PATH',
  );

  // Execute with validator + onProgress
  const events: any[] = [];
  const result = await catalog.execute(
    'rag.index_papers',
    { onProgress: (event: any) => events.push(event) },
    {},
  );
  assert.deepEqual(result, { indexed: true, mode: 'auto' });
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'progress');
  assert.deepEqual(events[0].payload, { completed: 1, total: 1 });

  // Execute rejects already-aborted AbortSignal with INTERRUPTED exit code
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => catalog.execute('rag.index_papers', { signal: controller.signal }, {}),
    (err: any) => err?.code === 'ABORTED' && err?.exitCode === CLI_EXIT_CODES.INTERRUPTED,
  );
});

test('buildProfileManifestSummary produces deterministic sorted toolNames, counts, and SHA-256 hash', () => {
  const { readOp, writeOp, fullOnlyOp } = makeSampleOps();
  const catalogA = createOperationCatalog([fullOnlyOp, writeOp, readOp]);
  const catalogB = createOperationCatalog([readOp, fullOnlyOp, writeOp]);

  const fullA = buildProfileManifestSummary(catalogA, 'full');
  const fullB = catalogB.summarizeProfile('full');

  assert.equal(fullA.profile, 'full');
  assert.equal(fullA.count, 3);
  assert.equal(fullA.toolCount, 3);
  assert.equal(fullA.readOnlyCount, 1);
  assert.equal(fullA.writeCount, 2);
  assert.deepEqual([...fullA.toolNames], [
    'index_papers',
    'list_rag_index_statuses',
    'reclaim_storage',
  ]);

  const expectedHash = crypto
    .createHash('sha256')
    .update(['index_papers', 'list_rag_index_statuses', 'reclaim_storage'].join('\n'), 'utf8')
    .digest('hex');
  assert.equal(fullA.sha256, expectedHash);
  assert.equal(fullA.toolNamesHash, expectedHash);
  assert.equal(fullA.sha256, fullB.sha256);

  const core = buildProfileManifestSummary(catalogA, 'core');
  assert.equal(core.count, 2);
  assert.deepEqual([...core.toolNames], ['index_papers', 'list_rag_index_statuses']);
  assert.notEqual(core.sha256, fullA.sha256);

  assert.throws(
    () => buildProfileManifestSummary(catalogA, 'invalid'),
    (err: any) => err?.code === 'INVALID_MCP_PROFILE',
  );
});

test('createOperationError, CLI_EXIT_CODES, and createProgressEvent conform to contract', () => {
  assert.deepEqual(CLI_EXIT_CODES, {
    OK: 0,
    ERROR: 1,
    INVALID_ARGS: 2,
    CONFLICT_OR_LOCK: 3,
    AUTH_OR_SECRET: 4,
    INTERRUPTED: 130,
  });

  const invalidErr = createOperationError('INVALID_ARGS', 'Missing paperId', { field: 'paperId' });
  assert.equal(invalidErr.code, 'INVALID_ARGS');
  assert.equal(invalidErr.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
  assert.deepEqual(invalidErr.toJSON().details, { field: 'paperId' });

  const conflictErr = createOperationError('LEASE_HELD', 'Lease already held');
  assert.equal(conflictErr.exitCode, CLI_EXIT_CODES.CONFLICT_OR_LOCK);

  const secretErr = createOperationError('SECRET_FIELD_FORBIDDEN', 'Secret blocked');
  assert.equal(secretErr.exitCode, CLI_EXIT_CODES.AUTH_OR_SECRET);

  const abortErr = createOperationError('CANCELLED', 'User interrupted');
  assert.equal(abortErr.exitCode, CLI_EXIT_CODES.INTERRUPTED);

  assert.equal(resolveCliExitCode('BACKUP_RESTORE_PENDING'), CLI_EXIT_CODES.CONFLICT_OR_LOCK);
  assert.equal(resolveCliExitCode('SECURE_CREDENTIAL_REQUIRED'), CLI_EXIT_CODES.AUTH_OR_SECRET);
  assert.equal(resolveCliExitCode('SOME_RUNTIME_FAILURE'), CLI_EXIT_CODES.ERROR);

  const started = createProgressEvent('started', { operationId: 'rag.index_papers' });
  assert.equal(started.type, 'started');
  assert.equal(typeof started.timestamp, 'string');
  assert.deepEqual(started.payload, { operationId: 'rag.index_papers' });

  const errEvent = createProgressEvent('error', secretErr);
  assert.equal(errEvent.type, 'error');
  assert.equal(errEvent.payload.code, 'SECRET_FIELD_FORBIDDEN');
  assert.equal(errEvent.payload.exitCode, CLI_EXIT_CODES.AUTH_OR_SECRET);

  assert.throws(
    () => createProgressEvent('unknown' as any, {}),
    (err: any) => err?.code === 'INVALID_PROGRESS_EVENT',
  );
});
