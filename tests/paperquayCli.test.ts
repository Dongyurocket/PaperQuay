import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test, { after } from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
  CLI_EXIT_CODES,
  createOperationCatalog,
  createOperationError,
  createProgressEvent,
  defineOperation,
} = require('../electron/core/operationCatalog.cjs');
const {
  CANONICAL_TOOL_MAPPINGS,
  MCP_ONLY_PARAM_NAMES,
  buildUnifiedCatalog,
  stripMcpOnlySchemaParams,
} = require('../electron/core/buildUnifiedCatalog.cjs');
const {
  formatJsonError,
  formatJsonSuccess,
  formatJsonlEvent,
  sanitizeCliError,
} = require('../electron/cli/formatters.cjs');
const { runCli } = require('../electron/cli/cliAdapter.cjs');
const mcpTools = require('../electron/mcp/mcpTools.cjs');

const TMP_ROOT = path.resolve('.tmp-work', 'w2-d-test');

function createTempDir(label: string): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, `${label}-`));
}

function createMemoryStream() {
  const chunks: Buffer[] = [];
  return {
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    },
    toBuffer() {
      return Buffer.concat(chunks);
    },
    toString() {
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}

after(() => {
  try {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
});

test('buildUnifiedCatalog covers all registered MCP tools with unique cliPath and filters MCP-only params', () => {
  const catalog = buildUnifiedCatalog();
  const registeredTools = mcpTools.TOOLS;

  assert.equal(catalog.size, registeredTools.length);
  assert.ok(catalog.size >= 70, `Expected at least 70 operations, got ${catalog.size}`);

  const cliPaths = new Set<string>();
  const opIds = new Set<string>();
  const mcpNames = new Set<string>();

  for (const op of catalog.list()) {
    const cliKey = op.cliMeta.path.join(' ');
    assert.equal(cliPaths.has(cliKey), false, `Duplicate cliPath detected: ${cliKey}`);
    assert.equal(opIds.has(op.operationId), false, `Duplicate operationId detected: ${op.operationId}`);
    assert.equal(mcpNames.has(op.mcpMeta.name), false, `Duplicate mcpMeta.name detected: ${op.mcpMeta.name}`);
    cliPaths.add(cliKey);
    opIds.add(op.operationId);
    mcpNames.add(op.mcpMeta.name);

    // Codex review invariant: pure MCP protocol params MUST NOT appear in CLI flags or CLI schema.
    const schemaProps = Object.keys(op.inputSchema?.properties || {});
    const flagNames = Array.isArray(op.cliMeta.flags)
      ? op.cliMeta.flags.map((f: any) => String(f?.name || ''))
      : [];
    const flagParamNames = Array.isArray(op.cliMeta.flags)
      ? op.cliMeta.flags.map((f: any) => String(f?.paramName || ''))
      : [];
    for (const mcpOnly of MCP_ONLY_PARAM_NAMES) {
      assert.equal(schemaProps.includes(mcpOnly), false, `${op.operationId} leaked ${mcpOnly} into inputSchema`);
      assert.equal(flagParamNames.includes(mcpOnly), false, `${op.operationId} leaked ${mcpOnly} into cliMeta.flags`);
      assert.equal(
        flagNames.includes('allow-while-app-running'),
        false,
        `${op.operationId} leaked --allow-while-app-running into cliMeta.flags`,
      );
    }
  }

  // Verify key canonical mappings exist (both current and planned Wave 2 mapping table).
  assert.deepEqual([...catalog.getByMcpName('search_papers')!.cliMeta.path], ['paper', 'search']);
  assert.deepEqual([...catalog.getByMcpName('index_papers')!.cliMeta.path], ['index', 'run']);
  assert.deepEqual(CANONICAL_TOOL_MAPPINGS.trigger_mineru_parse.path, ['mineru', 'parse']);
  assert.deepEqual(CANONICAL_TOOL_MAPPINGS.restore_note.path, ['note', 'restore']);
  assert.deepEqual(CANONICAL_TOOL_MAPPINGS.get_app_settings.path, ['settings', 'get']);
  assert.deepEqual(CANONICAL_TOOL_MAPPINGS.export_backup.path, ['backup', 'export']);

  // Verify all 105 canonical mappings have pairwise unique operationId and cliPath.
  const canonicalPaths = new Set<string>();
  const canonicalOpIds = new Set<string>();
  for (const [toolName, entry] of Object.entries<any>(CANONICAL_TOOL_MAPPINGS)) {
    const pKey = entry.path.join(' ');
    assert.equal(canonicalPaths.has(pKey), false, `Duplicate canonical cliPath ${pKey} on ${toolName}`);
    assert.equal(canonicalOpIds.has(entry.operationId), false, `Duplicate canonical operationId ${entry.operationId}`);
    canonicalPaths.add(pKey);
    canonicalOpIds.add(entry.operationId);
  }
  assert.equal(canonicalPaths.size, 105);

  // Verify dynamic Merge 2 takeover: new tools added to mcpTools.TOOLS automatically appear in catalog.
  const baseTools = mcpTools.TOOLS.filter(
    (tool: { name: string }) => tool.name !== 'trigger_mineru_parse' && tool.name !== 'export_backup',
  );
  const mergedCatalog = buildUnifiedCatalog({
    mcpToolsModule: {
      ...mcpTools,
      TOOLS: [
        ...baseTools,
        {
          name: 'trigger_mineru_parse',
          description: 'Trigger MinerU parse for papers.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
          inputSchema: {
            type: 'object',
            properties: {
              paperIds: { type: 'array', items: { type: 'string' } },
              allowWhileAppRunning: { type: 'boolean' },
            },
          },
        },
        {
          name: 'export_backup',
          description: 'Export encrypted backup archive without secrets.',
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
          inputSchema: {
            type: 'object',
            properties: {
              outputPath: { type: 'string' },
              credentialRef: { type: 'string' },
              allowWhileAppRunning: { type: 'boolean' },
            },
          },
        },
      ],
    },
  });
  assert.equal(mergedCatalog.size, baseTools.length + 2);
  assert.equal(mergedCatalog.getByCliPath(['mineru', 'parse'])?.mcpMeta.name, 'trigger_mineru_parse');
  assert.equal(mergedCatalog.getByCliPath(['backup', 'export'])?.mcpMeta.name, 'export_backup');
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      mergedCatalog.getByCliPath(['mineru', 'parse'])!.inputSchema.properties,
      'allowWhileAppRunning',
    ),
    false,
  );
});

test('--help is 100% static and never leaks dynamic settings, secrets, or MCP-only flags', async () => {
  const dataDir = createTempDir('help-secret-isolation');
  const settingsDir = path.join(dataDir, '.settings');
  fs.mkdirSync(settingsDir, { recursive: true });
  const sentinelSecret = 'sk-SENTINEL_SECRET_VALUE_DO_NOT_LEAK_987654321';
  const sentinelSetting = 'SENTINEL_CUSTOM_MODEL_NAME_XYZ';
  fs.writeFileSync(
    path.join(settingsDir, 'paperquay.config.json'),
    JSON.stringify({
      version: 2,
      revision: 9,
      settings: {
        embeddingModel: sentinelSetting,
        mineruApiToken: sentinelSecret,
      },
      secrets: {
        openaiApiKey: sentinelSecret,
      },
    }),
    'utf8',
  );

  let serviceFactoryCalls = 0;
  const catalog = buildUnifiedCatalog({
    extraOperations: [
      defineOperation({
        operationId: 'backup.export',
        domain: 'settingsAndBackup',
        readOnly: false,
        writeClass: 'C',
        inputSchema: {
          type: 'object',
          properties: {
            outputDir: { type: 'string', description: 'Output directory' },
            credentialRef: { type: 'string', description: 'Opaque OS credential reference' },
            allowWhileAppRunning: { type: 'boolean', description: 'MCP only' },
          },
        },
        mcpMeta: {
          name: 'export_backup',
          description: 'Export encrypted backup archive.',
          annotations: { readOnlyHint: false },
        },
        cliMeta: {
          path: ['backup', 'export'],
          summary: 'Export an encrypted secret-free backup archive',
          supportsJsonl: true,
        },
        handler: async () => ({ ok: true }),
      }),
    ],
  });

  for (const argv of [
    ['--data-dir', dataDir, '--help'],
    ['--data-dir', dataDir, 'index', '--help'],
    ['--data-dir', dataDir, 'index', 'run', '--help'],
    ['--data-dir', dataDir, 'backup', 'export', '--help'],
  ]) {
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const res = await runCli(argv, {
      catalog,
      serviceFactory: () => {
        serviceFactoryCalls += 1;
        throw new Error('serviceFactory must never be called for --help');
      },
      stdout,
      stderr,
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(res.outputMode, 'help');
    assert.equal(stderr.toString(), '');
    const out = stdout.toString();
    assert.equal(out.includes(sentinelSecret), false, '--help leaked secret');
    assert.equal(out.includes(sentinelSetting), false, '--help leaked dynamic setting');
    assert.equal(out.includes('allow-while-app-running'), false, '--help leaked MCP-only flag');
    assert.equal(out.includes('allowWhileAppRunning'), false, '--help leaked MCP-only param');
  }
  assert.equal(serviceFactoryCalls, 0);
});

test('--json outputs a single valid UTF-8 BOM-free JSON envelope and sanitizes errors', async () => {
  const catalog = buildUnifiedCatalog();

  // 1. Success envelope on list-commands
  const stdout = createMemoryStream();
  const stderr = createMemoryStream();
  const res = await runCli(['list-commands', '--group', 'index', '--json'], {
    catalog,
    stdout,
    stderr,
    signalTarget: null,
  });

  assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
  assert.equal(stderr.toString(), '');

  const rawBuf = stdout.toBuffer();
  assert.equal(
    rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
    false,
    '--json output must not start with UTF-8 BOM',
  );
  const parsed = JSON.parse(rawBuf.toString('utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.command, 'list-commands');
  assert.ok(parsed.data.count >= 4);

  // 2. Sanitized error envelope strips tokens/URL userinfo/headers
  const secretErr = Object.assign(
    new Error('Auth failed at https://user:topsecret@api.example.com/v1?api_key=sk-1234567890abcdef with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123456'),
    {
      code: 'MINERU_TOKEN_MISSING',
      details: {
        usedToken: 'abc***xyz',
        headers: { Authorization: 'Bearer sk-1234567890abcdef', 'X-Trace': 'ok' },
      },
    },
  );
  const errLine = formatJsonError(secretErr, { operationId: 'mineru.parse' });
  const errBuf = Buffer.from(errLine, 'utf8');
  assert.notEqual(errBuf[0], 0xef);
  const errParsed = JSON.parse(errLine);
  assert.equal(errParsed.ok, false);
  assert.equal(errParsed.error.code, 'MINERU_TOKEN_MISSING');
  assert.equal(errParsed.error.exitCode, CLI_EXIT_CODES.AUTH_OR_SECRET);
  assert.equal(errLine.includes('topsecret'), false);
  assert.equal(errLine.includes('sk-1234567890abcdef'), false);
  assert.equal(errLine.includes('usedToken'), false);
  assert.equal(errLine.includes('abc***xyz'), false);
  assert.equal(errLine.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(errParsed.error.details.headers['X-Trace'], 'ok');
});

test('--jsonl streams pure NDJSON started/progress/result events on stdout and keeps diagnostics on stderr', async () => {
  const stdout = createMemoryStream();
  const stderr = createMemoryStream();

  const streamingOp = defineOperation({
    operationId: 'test.stream',
    domain: 'test',
    readOnly: true,
    writeClass: 'read',
    inputSchema: {
      type: 'object',
      properties: { count: { type: 'integer' } },
    },
    mcpMeta: {
      name: 'test_stream_op',
      description: 'Streaming test operation',
      annotations: { readOnlyHint: true },
    },
    cliMeta: {
      path: ['test', 'stream'],
      summary: 'Stream progress events',
      supportsJsonl: true,
    },
    handler: async (ctx: any, input: any) => {
      const total = Number(input?.count || 2);
      stderr.write('diagnostic: starting stream batch\n');
      for (let i = 1; i <= total; i += 1) {
        ctx.onProgress?.(createProgressEvent('progress', { completed: i, total, usedToken: 'secret-should-strip' }));
      }
      return { processed: total };
    },
  });

  const catalog = createOperationCatalog([streamingOp]);
  const res = await runCli(['test', 'stream', '--count', '3', '--jsonl'], {
    catalog,
    service: {},
    stdout,
    stderr,
    signalTarget: null,
  });

  assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
  assert.equal(res.outputMode, 'jsonl');

  const rawBuf = stdout.toBuffer();
  assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false);

  const lines = rawBuf.toString('utf8').trim().split('\n');
  assert.equal(lines.length, 5); // started + 3 progress + result
  const events = lines.map((line) => JSON.parse(line));
  assert.deepEqual(
    events.map((e) => e.type),
    ['started', 'progress', 'progress', 'progress', 'result'],
  );
  assert.equal(events[1].payload.completed, 1);
  assert.equal(events[1].payload.usedToken, undefined, 'progress payload must strip sensitive fields');
  assert.equal(events[4].payload.ok, true);
  assert.deepEqual(events[4].payload.data, { processed: 3 });

  // Diagnostics strictly on stderr, never contaminating stdout.
  assert.match(stderr.toString(), /diagnostic: starting stream batch/);
  assert.equal(stdout.toString().includes('diagnostic:'), false);
});

test('canonical exit codes 0 / 2 / 3 / 4 / 130 and --allow-parallel injection', async () => {
  let receivedAllowWhileAppRunning: unknown = undefined;

  const ops = [
    defineOperation({
      operationId: 'demo.ok',
      domain: 'demo',
      readOnly: true,
      writeClass: 'read',
      inputSchema: { type: 'object', properties: {} },
      mcpMeta: { name: 'demo_ok', description: 'ok', annotations: { readOnlyHint: true } },
      cliMeta: { path: ['demo', 'ok'], summary: 'ok' },
      handler: async () => ({ status: 'ok' }),
    }),
    defineOperation({
      operationId: 'demo.conflict',
      domain: 'demo',
      readOnly: false,
      writeClass: 'B',
      inputSchema: {
        type: 'object',
        properties: {
          allowWhileAppRunning: { type: 'boolean' },
        },
      },
      mcpMeta: { name: 'demo_conflict', description: 'conflict', annotations: { readOnlyHint: false } },
      cliMeta: { path: ['demo', 'conflict'], summary: 'conflict' },
      handler: async (ctx: any, input: any) => {
        receivedAllowWhileAppRunning = ctx.allowParallel ? true : input.allowWhileAppRunning;
        if (!ctx.allowParallel) {
          throw createOperationError('APP_RUNNING_WRITE_BLOCKED', 'Desktop app is running');
        }
        return { wrote: true };
      },
    }),
    defineOperation({
      operationId: 'demo.secret',
      domain: 'demo',
      readOnly: false,
      writeClass: 'B',
      inputSchema: { type: 'object', properties: {} },
      mcpMeta: { name: 'demo_secret', description: 'secret', annotations: { readOnlyHint: false } },
      cliMeta: { path: ['demo', 'secret'], summary: 'secret' },
      handler: async () => {
        throw createOperationError('SECRET_FIELD_FORBIDDEN', 'Secret key cannot be modified');
      },
    }),
  ];

  const catalog = createOperationCatalog(ops);

  // Exit 0
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'ok', '--json'], { catalog, service: {}, stdout, stderr: createMemoryStream(), signalTarget: null });
    assert.equal(res.exitCode, 0);
  }

  // Exit 2 (INVALID_ARGS): unknown flag, --json + --jsonl, MCP-only flag
  for (const badArgv of [
    ['demo', 'ok', '--unknown-flag', '1'],
    ['demo', 'ok', '--json', '--jsonl'],
    ['demo', 'conflict', '--allow-while-app-running'],
    ['demo', 'conflict', '--allowWhileAppRunning=true'],
    ['nonexistent-group', 'action'],
  ]) {
    const res = await runCli(badArgv, {
      catalog,
      service: {},
      stdout: createMemoryStream(),
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS, `Expected exit 2 for ${badArgv.join(' ')}`);
  }

  // Exit 3 (CONFLICT_OR_LOCK) without --allow-parallel
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'conflict', '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.CONFLICT_OR_LOCK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'APP_RUNNING_WRITE_BLOCKED');
  }

  // Exit 0 with --allow-parallel injected by CLI transport
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'conflict', '--allow-parallel', '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(receivedAllowWhileAppRunning, true);
  }

  // Exit 4 (AUTH_OR_SECRET)
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'secret', '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.AUTH_OR_SECRET);
  }

  // Verify sanitizeCliError maps MCP_WRITE_DISABLED -> 3 and CANCELLED -> 130
  assert.equal(sanitizeCliError({ code: 'MCP_WRITE_DISABLED', message: 'off' }).exitCode, CLI_EXIT_CODES.CONFLICT_OR_LOCK);
  assert.equal(sanitizeCliError({ code: 'CANCELLED', message: 'aborted' }).exitCode, CLI_EXIT_CODES.INTERRUPTED);
  assert.equal(formatJsonSuccess({ ok: 1 }).includes('\uFEFF'), false);
  assert.equal(formatJsonlEvent('started', { a: 1 }).includes('\uFEFF'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(stripMcpOnlySchemaParams({ type: 'object', properties: { allowWhileAppRunning: { type: 'boolean' }, a: { type: 'string' } } }).properties, 'allowWhileAppRunning'), false);
});

test('backup export rejects --password on argv and reads password cleanly via --password-stdin', async () => {
  let capturedPassword = '';

  const backupExportOp = defineOperation({
    operationId: 'backup.export',
    domain: 'settingsAndBackup',
    readOnly: false,
    writeClass: 'C',
    inputSchema: {
      type: 'object',
      properties: {
        outputDir: { type: 'string' },
        credentialRef: { type: 'string' },
      },
    },
    mcpMeta: {
      name: 'export_backup',
      description: 'Export encrypted secret-free backup archive.',
      annotations: { readOnlyHint: false },
    },
    cliMeta: {
      path: ['backup', 'export'],
      summary: 'Export encrypted backup archive',
      supportsJsonl: true,
    },
    handler: async (ctx: any, input: any) => {
      capturedPassword = typeof ctx.passwordProvider === 'function' ? ctx.passwordProvider() : '';
      return {
        archivePath: path.join(String(input.outputDir || '/tmp'), 'backup.pqbackup'),
        encrypted: true,
      };
    },
  });

  const catalog = createOperationCatalog([backupExportOp]);

  // 1. Plaintext --password on argv is strictly rejected (INVALID_ARGS, exit code 2).
  for (const argv of [
    ['backup', 'export', '--password', 'my-plain-secret', '--json'],
    ['backup', 'export', '--password=my-plain-secret', '--json'],
    ['backup', 'export', '--input-json', '{"password":"my-plain-secret"}', '--json'],
  ]) {
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const res = await runCli(argv, {
      catalog,
      service: {},
      stdout,
      stderr,
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
    assert.equal(stdout.toString().includes('my-plain-secret'), false, 'must never echo plaintext password');
    assert.equal(stderr.toString().includes('my-plain-secret'), false, 'must never echo plaintext password');
  }

  // 2. Non-TTY without --password-stdin or --credential-ref returns SECURE_CREDENTIAL_REQUIRED (exit 4).
  {
    const nonTtyStdin = new PassThrough();
    const stdout = createMemoryStream();
    const res = await runCli(['backup', 'export', '--json'], {
      catalog,
      service: {},
      stdin: nonTtyStdin as any,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.AUTH_OR_SECRET);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'SECURE_CREDENTIAL_REQUIRED');
  }

  // 3. --password-stdin reads secret cleanly and never leaks it to stdout/stderr.
  {
    const stdinStream = new PassThrough();
    stdinStream.end('Super$ecret!Passphrase#2026\r\n');
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const res = await runCli(['backup', 'export', '--output-dir', 'exports', '--password-stdin', '--json'], {
      catalog,
      service: {},
      stdin: stdinStream as any,
      stdout,
      stderr,
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(capturedPassword, 'Super$ecret!Passphrase#2026');
    assert.equal(stdout.toString().includes('Super$ecret!Passphrase#2026'), false);
    assert.equal(stderr.toString().includes('Super$ecret!Passphrase#2026'), false);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.ok, true);
    assert.equal(body.data.encrypted, true);
  }
});

test('SIGINT triggers ordered graceful cancellation: abort -> short tx -> terminal event -> staging cleanup -> lease release -> exit 130', async () => {
  const tempDir = createTempDir('sigint-order');
  const stagingFile = path.join(tempDir, 'job.part');
  fs.writeFileSync(stagingFile, 'temporary staging bytes', 'utf8');

  const steps: string[] = [];
  let shortTxCompleted = false;
  let leaseReleased = false;
  const signalBus = new EventEmitter();

  const slowOp = defineOperation({
    operationId: 'test.slow_job',
    domain: 'test',
    readOnly: false,
    writeClass: 'A',
    inputSchema: { type: 'object', properties: {} },
    mcpMeta: { name: 'test_slow_job', description: 'slow job', annotations: { readOnlyHint: false } },
    cliMeta: { path: ['test', 'slow'], summary: 'slow cancellable job', supportsJsonl: true },
    handler: async (ctx: any) => {
      ctx.registerTempPath(stagingFile);
      ctx.registerLeaseReleaser(async () => {
        leaseReleased = true;
        steps.push('lease_released_callback');
      });

      return await new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          // Begin a short non-interruptible SQLite-like transaction that must finish before teardown.
          void ctx.runShortTransaction(async () => {
            await new Promise((r) => setTimeout(r, 30));
            shortTxCompleted = true;
            steps.push('short_tx_finished');
          });
          reject(createOperationError('INTERRUPTED', 'Cancelled via SIGINT', { exitCode: CLI_EXIT_CODES.INTERRUPTED }));
        }, { once: true });

        // Trigger SIGINT shortly after handler enters running state.
        setTimeout(() => {
          signalBus.emit('SIGINT');
        }, 15);
      });
    },
  });

  const catalog = createOperationCatalog([slowOp]);
  const stdout = createMemoryStream();
  const stderr = createMemoryStream();

  const res = await runCli(['test', 'slow', '--jsonl'], {
    catalog,
    service: {},
    stdout,
    stderr,
    signalTarget: signalBus,
    onLifecycleStep: (step: string) => steps.push(step),
  });

  assert.equal(res.exitCode, CLI_EXIT_CODES.INTERRUPTED);
  assert.equal(shortTxCompleted, true, 'short non-interruptible transaction must complete before exit');
  assert.equal(fs.existsSync(stagingFile), false, 'temporary staging file must be cleaned up');
  assert.equal(leaseReleased, true, 'cross-process lease must be released');

  // Verify strict ordering of lifecycle phases.
  const idxAbort = steps.indexOf('abort_triggered');
  const idxWaitTx = steps.indexOf('wait_short_transaction');
  const idxTxDone = steps.indexOf('short_tx_finished');
  const idxEmit = steps.indexOf('emit_terminal');
  const idxCleanup = steps.indexOf('cleanup_staging');
  const idxLease = steps.indexOf('release_leases');
  const idxLeaseCb = steps.indexOf('lease_released_callback');

  assert.ok(idxAbort >= 0 && idxAbort < idxWaitTx, `Expected abort before wait_short_transaction: ${steps.join(' -> ')}`);
  assert.ok(idxTxDone < idxEmit, `Expected short tx to finish before emit_terminal: ${steps.join(' -> ')}`);
  assert.ok(idxEmit < idxCleanup, `Expected emit_terminal before cleanup_staging: ${steps.join(' -> ')}`);
  assert.ok(idxCleanup < idxLease, `Expected cleanup_staging before release_leases: ${steps.join(' -> ')}`);
  assert.ok(idxLease < idxLeaseCb, `Expected release_leases before callback: ${steps.join(' -> ')}`);

  const events = stdout.toString().trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events[0].type, 'started');
  assert.equal(events[events.length - 1].type, 'error');
  assert.equal(events[events.length - 1].payload.exitCode, CLI_EXIT_CODES.INTERRUPTED);
});

test('bin/paperquay-cli.cjs runs cleanly as standalone process against isolated dataDir', () => {
  const dataDir = createTempDir('standalone-bin');
  const cliEntry = path.resolve('bin', 'paperquay-cli.cjs');

  const rawOut = execFileSync(
    process.execPath,
    [cliEntry, 'capabilities', '--data-dir', dataDir, '--json'],
    { encoding: 'buffer' },
  );

  assert.equal(rawOut[0] === 0xef && rawOut[1] === 0xbb && rawOut[2] === 0xbf, false, 'stdout must have no BOM');
  const parsed = JSON.parse(rawOut.toString('utf8'));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.command, 'capabilities');
  assert.equal(parsed.data.profile, 'full');
  assert.equal(parsed.data.operationCount, mcpTools.TOOLS.length);
  assert.equal(parsed.data.supportsBatchIndex, true);
});

test('Windows pq.cmd and Linux pq wrappers conform to security & encoding invariants', () => {
  const winWrapperPath = path.resolve('packaging', 'wrappers', 'pq.cmd');
  const linuxWrapperPath = path.resolve('packaging', 'wrappers', 'pq');

  const winBytes = fs.readFileSync(winWrapperPath);
  const winText = winBytes.toString('utf8');
  assert.equal(winBytes[0] === 0xef && winBytes[1] === 0xbb && winBytes[2] === 0xbf, false, 'pq.cmd must not have BOM');
  assert.equal(/\bchcp\b/i.test(winText), false, 'pq.cmd must NEVER invoke chcp');
  assert.match(winText, /setlocal\s+DisableDelayedExpansion/i);
  assert.match(winText, /set\s+"ELECTRON_RUN_AS_NODE=1"/i);
  assert.match(winText, /%~dp0/);
  assert.match(winText, /resources\\paperquay-mcp\\cli\.cjs/i);
  assert.match(winText, /%\*/);
  assert.match(winText, /ERRORLEVEL/);

  const linuxBytes = fs.readFileSync(linuxWrapperPath);
  const linuxText = linuxBytes.toString('utf8');
  assert.equal(linuxText.startsWith('#!/bin/sh\n'), true, 'Linux wrapper must start with #!/bin/sh and use LF');
  assert.equal(linuxText.includes('\r\n'), false, 'Linux wrapper must use LF line endings');
  assert.match(linuxText, /mcp-runtime\/cli\.cjs/);
  assert.match(linuxText, /exec env ELECTRON_RUN_AS_NODE=1/);
});

test(
  'Windows pq.cmd handles install path with spaces, parentheses, Chinese chars, %* forwarding, and exit codes',
  { skip: process.platform !== 'win32' },
  () => {
    const baseDir = createTempDir('win-wrapper');
    const installDir = path.join(baseDir, 'PaperQuay (测试 路径) v3');
    const resourcesMcpDir = path.join(installDir, 'resources', 'paperquay-mcp');
    fs.mkdirSync(resourcesMcpDir, { recursive: true });

    // Copy pq.cmd into installDir
    const wrapperDest = path.join(installDir, 'pq.cmd');
    fs.copyFileSync(path.resolve('packaging', 'wrappers', 'pq.cmd'), wrapperDest);

    // Place node.exe as PaperQuay.exe (hardlink if same volume, else copy)
    const fakeExe = path.join(installDir, 'PaperQuay.exe');
    try {
      fs.linkSync(process.execPath, fakeExe);
    } catch {
      fs.copyFileSync(process.execPath, fakeExe);
    }

    // Probe cli.cjs echoing argv & ELECTRON_RUN_AS_NODE and returning requested exit code
    const probeCli = path.join(resourcesMcpDir, 'cli.cjs');
    fs.writeFileSync(
      probeCli,
      `'use strict';
const args = process.argv.slice(2);
const exitIdx = args.indexOf('--exit');
const exitCode = exitIdx >= 0 ? Number(args[exitIdx + 1]) : 0;
process.stdout.write(JSON.stringify({
  runAsNode: process.env.ELECTRON_RUN_AS_NODE || '',
  args,
}) + '\\n');
process.exit(exitCode);
`,
      'utf8',
    );

    // Test 1: Complex args including spaces, exclamation mark, and Chinese characters via cmd.exe; exit code 0
    const run1 = spawnSync(
      'cmd.exe',
      ['/d', '/s', '/c', `""${wrapperDest}" paper search "中文 检索!" --limit=5 --json"`],
      {
        windowsVerbatimArguments: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      },
    );
    assert.equal(run1.status, 0, String(run1.stderr || ''));
    const out1 = Buffer.from(run1.stdout || '');
    assert.equal(out1[0] === 0xef && out1[1] === 0xbb && out1[2] === 0xbf, false);
    const parsed1 = JSON.parse(out1.toString('utf8'));
    assert.equal(parsed1.runAsNode, '1');
    assert.deepEqual(parsed1.args, ['paper', 'search', '中文 检索!', '--limit=5', '--json']);

    // Test 2: Non-zero exit codes (2, 3, 4, 130) pass through accurately without leaking ELECTRON_RUN_AS_NODE
    for (const expectedCode of [2, 3, 4, 130]) {
      const res = spawnSync(
        'cmd.exe',
        ['/d', '/s', '/c', `""${wrapperDest}" --exit ${expectedCode}"`],
        {
          windowsVerbatimArguments: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
        },
      );
      assert.equal(res.status, expectedCode, `pq.cmd must forward exit code ${expectedCode}`);
    }

    // Test 3: Verify ELECTRON_RUN_AS_NODE does NOT leak into the caller's cmd.exe environment
    const leakRun = spawnSync(
      'cmd.exe',
      ['/d', '/s', '/c', `""${wrapperDest}" --exit 0 >nul & if defined ELECTRON_RUN_AS_NODE (echo LEAKED) else (echo CLEAN)"`],
      {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
      },
    );
    assert.equal(String(leakRun.stdout || '').trim(), 'CLEAN', 'pq.cmd must not leak ELECTRON_RUN_AS_NODE to caller');
  },
);

test('installer.nsh implements opt-in HKCU-only PATH with WM_SETTINGCHANGE and surgical uninstall cleanup', () => {
  const nsh = fs.readFileSync(path.resolve('installer.nsh'), 'utf8');

  // Strictly opt-in (default unchecked) and HKCU-only (never HKLM / LocalMachine)
  assert.match(nsh, /!macro\s+customPageAfterChangeDir/);
  assert.match(nsh, /NSD_CreateCheckbox/);
  assert.match(nsh, /NSD_Uncheck/);
  assert.match(nsh, /!macro\s+customInstall/);
  assert.match(nsh, /!macro\s+customUnInstall/);
  assert.match(nsh, /CurrentUser/);
  assert.match(nsh, /WM_SETTINGCHANGE/);
  assert.match(nsh, /DoNotExpandEnvironmentNames/);
  const nonCommentNsh = nsh
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith(';'))
    .join('\n');
  assert.equal(/LocalMachine|HKLM|HKEY_LOCAL_MACHINE/i.test(nonCommentNsh), false, 'installer.nsh must NEVER touch HKLM');

  if (process.platform === 'win32') {
    // Verify the exact append & surgical remove PATH transformation logic in PowerShell
    // preserving %USERPROFILE% and preserving entries added AFTER PaperQuay install.
    const psScript = [
      "$target = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\PaperQuay'",
      "$initial = '%USERPROFILE%\\bin;C:\\Tools'",
      "$norm = $target.Trim().TrimEnd('\\')",
      "$parts = @($initial -split ';' | ? { $_.Trim() -ne '' })",
      "$exists = $false; foreach ($p in $parts) { if ($p.Trim().TrimEnd('\\') -ieq $norm) { $exists = $true; break } }",
      "if (-not $exists) { $parts += $target }",
      "$afterInstall = $parts -join ';'",
      // Simulate user adding a new PATH entry AFTER installing PaperQuay
      "$afterUserEdit = $afterInstall + ';D:\\MyLaterTools\\bin'",
      // Uninstall removes ONLY PaperQuay's segment
      "$kept = @($afterUserEdit -split ';' | ? { $s = $_.Trim(); $s -ne '' -and ($s.TrimEnd('\\') -ine $norm) })",
      "$afterUninstall = $kept -join ';'",
      "if ($afterInstall -ne '%USERPROFILE%\\bin;C:\\Tools;C:\\Users\\Alice\\AppData\\Local\\Programs\\PaperQuay') { exit 10 }",
      "if ($afterUninstall -ne '%USERPROFILE%\\bin;C:\\Tools;D:\\MyLaterTools\\bin') { exit 11 }",
      'exit 0',
    ].join('; ');
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-C', psScript], { stdio: 'pipe' });
  }
});
