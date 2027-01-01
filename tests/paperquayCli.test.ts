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
  formatCompactResult,
  formatGroupHelp,
  formatHumanError,
  formatJsonError,
  formatJsonSuccess,
  formatJsonlEvent,
  formatOperationHelp,
  formatTableResult,
  sanitizeCliError,
} = require('../electron/cli/formatters.cjs');
const {
  describeOperation,
} = require('../electron/cli/describe.cjs');
const {
  parseOperationArgs,
  resolveOperationRoute,
  runCli,
} = require('../electron/cli/cliAdapter.cjs');
const {
  recordSessionHistory,
} = require('../electron/cli/sessionStore.cjs');
const {
  inspectCliEnvironment,
} = require('../electron/shared/mcpClientDiagnostics.cjs');
const setupShim = require('../electron/cli/setupShim.cjs');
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
    fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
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

// ============================================================================
// Layer 1: Expanded Unit & Parser Contract Tests (Agent-Native pq CLI)
// ============================================================================

test('Layer 1: zero positional mismatches across all 105 ops and zero operationId/cliPath drift across all domain *_OPERATION_DEFINITIONS', () => {
  const catalog = buildUnifiedCatalog();
  assert.equal(catalog.size, 105, `Expected 105 registered operations, got ${catalog.size}`);

  // 1. Every declared positional across all 105 operations must exist in inputSchema.properties.
  for (const op of catalog.list()) {
    const props = op.inputSchema?.properties || {};
    const positionals = Array.isArray(op.cliMeta.positionals) ? op.cliMeta.positionals : [];
    for (const pos of positionals) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(props, pos.name),
        true,
        `Positional "${pos.name}" on "${op.cliMeta.path.join(' ')}" (${op.operationId}) does not exist in inputSchema.properties`,
      );
    }
  }

  // 2. Scan every electron/mcp/domains/*.cjs file for *_OPERATION_DEFINITIONS / OPERATION_DEFINITIONS.
  const domainsDir = path.resolve('electron', 'mcp', 'domains');
  const domainFiles = fs.readdirSync(domainsDir).filter((f) => f.endsWith('.cjs')).sort();
  let domainOpCount = 0;
  let filesWithDefs = 0;

  for (const fileName of domainFiles) {
    const mod = require(path.join(domainsDir, fileName));
    let foundInFile = false;
    for (const [exportName, exportVal] of Object.entries<any>(mod)) {
      if (!exportName.endsWith('_OPERATION_DEFINITIONS') && exportName !== 'OPERATION_DEFINITIONS') {
        continue;
      }
      if (!Array.isArray(exportVal)) continue;
      foundInFile = true;
      for (const opDef of exportVal) {
        domainOpCount += 1;
        const mcpName = String(opDef?.mcpMeta?.name || '');
        assert.ok(mcpName, `${fileName}.${exportName} has entry missing mcpMeta.name`);

        const canonical = CANONICAL_TOOL_MAPPINGS[mcpName];
        assert.ok(canonical, `${fileName}: ${mcpName} is missing from CANONICAL_TOOL_MAPPINGS`);
        assert.equal(
          opDef.operationId,
          canonical.operationId,
          `${fileName}: operationId drift on ${mcpName} (${opDef.operationId} !== ${canonical.operationId})`,
        );
        assert.deepEqual(
          [...(opDef.cliMeta?.path || [])],
          [...canonical.path],
          `${fileName}: cliPath drift on ${mcpName}`,
        );

        const registered = catalog.getByMcpName(mcpName);
        assert.ok(registered, `${fileName}: ${mcpName} is not registered in unified catalog`);
        assert.equal(registered.operationId, canonical.operationId, `Catalog operationId drift on ${mcpName}`);
        assert.deepEqual([...registered.cliMeta.path], [...canonical.path], `Catalog cliPath drift on ${mcpName}`);
      }
    }
    if (foundInFile) filesWithDefs += 1;
  }

  assert.ok(filesWithDefs >= 15, `Expected at least 15 domain files with *_OPERATION_DEFINITIONS, got ${filesWithDefs}`);
  assert.ok(domainOpCount >= 35, `Expected at least 35 domain operation definitions, got ${domainOpCount}`);
});

test('Layer 1: paper import positional binds to paths without comma-splitting, zotero notes positional works, nullable flags coerce to null', () => {
  const catalog = buildUnifiedCatalog();

  // 1. paper import positional binds to `paths` and preserves commas in academic filenames
  const importOp = catalog.getByCliPath(['paper', 'import']);
  assert.ok(importOp, 'paper import operation must exist');
  const commaPath1 = 'C:\\Papers\\Smith, 2024.pdf';
  const commaPath2 = 'D:\\Library\\Doe, J., 2025.pdf';

  const parsedPositional = parseOperationArgs(importOp, [commaPath1]);
  assert.deepEqual(parsedPositional.paths, [commaPath1]);
  assert.equal(Object.prototype.hasOwnProperty.call(parsedPositional, 'filePaths'), false);

  const parsedVariadic = parseOperationArgs(importOp, [commaPath1, commaPath2]);
  assert.deepEqual(parsedVariadic.paths, [commaPath1, commaPath2]);

  const parsedFlag = parseOperationArgs(importOp, ['--paths', commaPath1, '--paths', commaPath2]);
  assert.deepEqual(parsedFlag.paths, [commaPath1, commaPath2]);

  // 2. zotero notes <itemKey> positional binds cleanly
  const zoteroNotesOp = catalog.getByCliPath(['zotero', 'notes']);
  assert.ok(zoteroNotesOp, 'zotero notes operation must exist');
  const parsedZotero = parseOperationArgs(zoteroNotesOp, ['ABCD1234']);
  assert.equal(parsedZotero.itemKey, 'ABCD1234');

  // 3. Nullable flags (`--language null`, `--clear-language`) coerce to JavaScript null
  const updateTransOp = catalog.getByCliPath(['attachment', 'update-translated']);
  assert.ok(updateTransOp, 'attachment update-translated operation must exist');
  const parsedNullVal = parseOperationArgs(updateTransOp, ['--paper-id', 'p1', '--language', 'null']);
  assert.equal(parsedNullVal.language, null);

  const parsedClearFlag = parseOperationArgs(updateTransOp, ['--paper-id', 'p1', '--clear-language']);
  assert.equal(parsedClearFlag.language, null);
});

test('Layer 1: pq describe (and schema alias) covers all 105 ops statically with zero MCP tool name leaks in --help and describe', async () => {
  const catalog = buildUnifiedCatalog();
  const ops = catalog.list();
  assert.equal(ops.length, 105);

  const mcpNames = ops.map((op: any) => String(op.mcpMeta.name));
  const escapedNames = mcpNames
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  // Word-boundary match that ignores dot-prefixed operationId suffixes like `rag.index_papers`.
  const leakRegex = new RegExp(`(?<![.\\w])(${escapedNames.join('|')})(?![.\\w])`);

  // Check group --help for every command group
  const groups = [...new Set(ops.map((op: any) => String(op.cliMeta.path[0])))].sort();
  for (const group of groups) {
    const groupHelp = formatGroupHelp(catalog, group);
    const match = groupHelp.match(leakRegex);
    assert.equal(match, null, `Group help for "${group}" leaked MCP tool name: ${match?.[0]}`);
  }

  let serviceFactoryCalls = 0;
  const failFactory = () => {
    serviceFactoryCalls += 1;
    throw new Error('serviceFactory must never be invoked by static describe/schema');
  };

  for (const op of ops) {
    const [group, action] = op.cliMeta.path;

    // 1. Operation --help leak check (excluding the explicit `Operation ID: <domain>.<name>` header)
    const helpText = formatOperationHelp(op, { catalog });
    const helpWithoutOpId = helpText
      .split(/\r?\n/)
      .filter((line: string) => !line.startsWith('Operation ID:'))
      .join('\n');
    const helpLeak = helpWithoutOpId.match(leakRegex);
    assert.equal(
      helpLeak,
      null,
      `Help text for "pq ${group} ${action}" leaked MCP tool name: ${helpLeak?.[0]}`,
    );

    // 2. `pq describe <group> <action> --json` static check
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const res = await runCli(['describe', group, action, '--json'], {
      catalog,
      serviceFactory: failFactory,
      stdout,
      stderr,
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK, `describe failed for ${group} ${action}: ${stderr.toString()}`);
    assert.equal(stderr.toString(), '');
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.command, 'describe');
    assert.equal(parsed.data.command, `${group} ${action}`);
    assert.equal(parsed.data.operationId, op.operationId);
    assert.ok(Array.isArray(parsed.data.flags));
    assert.ok(Array.isArray(parsed.data.positionals));
    assert.ok(Array.isArray(parsed.data.examples) && parsed.data.examples.length >= 1);

    // Check zero MCP tool name leaks in describe output (excluding `operationId` field itself)
    const { operationId: _ignoredOpId, ...describeCheckable } = parsed.data;
    const descText = JSON.stringify(describeCheckable);
    const descLeak = descText.match(leakRegex);
    assert.equal(
      descLeak,
      null,
      `describe JSON for "pq ${group} ${action}" leaked MCP tool name: ${descLeak?.[0]}`,
    );
  }

  // 3. Verify `pq schema` alias works identically and statically
  {
    const stdout = createMemoryStream();
    const res = await runCli(['schema', 'paper', 'search', '--json'], {
      catalog,
      serviceFactory: failFactory,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const parsed = JSON.parse(stdout.toString());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.data.operationId, 'paper.search');
    assert.equal(describeOperation(catalog.getByCliPath(['paper', 'search'])!, { catalog }).operationId, 'paper.search');
  }

  assert.equal(serviceFactoryCalls, 0);
});

test('Layer 1: pq category create --help omits --action; graph relation-create and graph alias-upsert route cleanly', async () => {
  const catalog = buildUnifiedCatalog();

  // 1. pq category create --help prints Usage: pq category create without --action flag
  {
    const stdout = createMemoryStream();
    const stderr = createMemoryStream();
    const res = await runCli(['category', 'create', '--help'], {
      catalog,
      serviceFactory: () => {
        throw new Error('must not instantiate service for --help');
      },
      stdout,
      stderr,
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(stderr.toString(), '');
    const out = stdout.toString();
    assert.match(out, /^Usage:\s+pq category create\b/m);
    assert.equal(/^\s+--action\b/m.test(out), false, 'pq category create --help must not expose --action flag');
  }

  // 2. graph relation-create routes to graph.manage_relation with preset action='create'
  const relRoute = resolveOperationRoute(catalog, 'graph', 'relation-create');
  assert.ok(relRoute, 'graph relation-create must resolve');
  assert.equal(relRoute.operation.operationId, 'graph.manage_relation');
  assert.deepEqual(relRoute.presetInput, { action: 'create' });
  assert.deepEqual([...relRoute.resolvedPath], ['graph', 'relation-create']);

  // 3. graph alias-upsert routes to graph.manage_author_alias with preset action='upsert'
  const aliasRoute = resolveOperationRoute(catalog, 'graph', 'alias-upsert');
  assert.ok(aliasRoute, 'graph alias-upsert must resolve');
  assert.equal(aliasRoute.operation.operationId, 'graph.manage_author_alias');
  assert.deepEqual(aliasRoute.presetInput, { action: 'upsert' });
  assert.deepEqual([...aliasRoute.resolvedPath], ['graph', 'alias-upsert']);

  // 4. Both graph shorthands render clean --help without --action
  for (const [grp, act] of [['graph', 'relation-create'], ['graph', 'alias-upsert']]) {
    const stdout = createMemoryStream();
    const res = await runCli([grp, act, '--help'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const out = stdout.toString();
    assert.match(out, new RegExp(`^Usage:\\s+pq ${grp} ${act}\\b`, 'm'));
    assert.equal(/^\s+--action\b/m.test(out), false);
  }
});

test('Layer 1: formats (table/compact/json/jsonl/raw), PQ_DEFAULT_FORMAT, --fields, --ids-only, --raw, --input-json -, --stdin-ids, -l, and --max-output-bytes', async () => {
  let capturedInput: Record<string, any> = {};

  const searchOp = defineOperation({
    operationId: 'demo.search',
    domain: 'demo',
    readOnly: true,
    writeClass: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
        paperIds: { type: 'array', items: { type: 'string' } },
      },
    },
    mcpMeta: { name: 'demo_search', description: 'Demo search', annotations: { readOnlyHint: true } },
    cliMeta: {
      path: ['demo', 'search'],
      summary: 'Demo search',
      positionals: [{ name: 'query', required: false }],
    },
    handler: async (_ctx: any, input: any) => {
      capturedInput = { ...input };
      return {
        total: 2,
        papers: [
          { id: 'paper-1', title: 'Aeroacoustics Study', year: 2024, abstract: 'A'.repeat(200) },
          { id: 'paper-2', title: 'Rotor Wake Analysis', year: 2025, abstract: 'B'.repeat(200) },
        ],
      };
    },
  });
  const catalog = createOperationCatalog([searchOp]);

  // 1. --format table
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--format', 'table'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const out = stdout.toString();
    assert.match(out, /ID\s+YEAR\s+RAG\s+TITLE/);
    assert.match(out, /paper-1/);
    assert.match(out, /Aeroacoustics Study/);
    assert.ok(formatTableResult({ papers: [{ id: 'p1', title: 'T' }] }, { command: 'paper search' }).includes('ID'));
  }

  // 2. --format compact
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--format', 'compact'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const out = stdout.toString();
    assert.match(out, /papers: 2/);
    assert.match(out, /- paper-1 \| Aeroacoustics Study/);
    assert.ok(formatCompactResult({ papers: [{ id: 'p1', title: 'T' }] }).includes('p1'));
  }

  // 3. --format json
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--format', 'json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.ok, true);
    assert.equal(body.data.papers.length, 2);
  }

  // 4. --format jsonl
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--format', 'jsonl'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const events = stdout.toString().trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(events[0].type, 'started');
    assert.equal(events[events.length - 1].type, 'result');
    assert.equal(events[events.length - 1].payload.ok, true);
  }

  // 5. --format raw and --raw
  for (const flagArgs of [['--format', 'raw'], ['--raw']]) {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', ...flagArgs], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.ok, undefined, 'raw mode must unwrap { ok, data } envelope');
    assert.equal(body.total, 2);
    assert.equal(body.papers.length, 2);
  }

  // 6. PQ_DEFAULT_FORMAT=json environment variable
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      env: { ...process.env, PQ_DEFAULT_FORMAT: 'json' },
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.ok, true);
    assert.equal(body.data.total, 2);
  }

  // 7. --fields projection
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--fields', 'id,title', '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.deepEqual(body.data.papers, [
      { id: 'paper-1', title: 'Aeroacoustics Study' },
      { id: 'paper-2', title: 'Rotor Wake Analysis' },
    ]);
  }

  // 8. --ids-only
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--ids-only'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(stdout.toString(), 'paper-1\npaper-2\n');
  }

  // 9. --input-json - (stdin with UTF-8 BOM)
  {
    const stdin = new PassThrough();
    stdin.end('\uFEFF{"query":"vortex","limit":4}');
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--input-json', '-', '--json'], {
      catalog,
      service: {},
      stdin: stdin as any,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.equal(capturedInput.query, 'vortex');
    assert.equal(capturedInput.limit, 4);
  }

  // 10. --stdin-ids + `-l` short flag
  {
    const stdin = new PassThrough();
    stdin.end('p-alpha\np-beta\n');
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--stdin-ids', '-l', '7', '--json'], {
      catalog,
      service: {},
      stdin: stdin as any,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.deepEqual(capturedInput.paperIds, ['p-alpha', 'p-beta']);
    assert.equal(capturedInput.limit, 7);
  }

  // 11. --max-output-bytes payload size guard warning
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'search', '--max-output-bytes', '64', '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.ok(Array.isArray(body.warnings) && body.warnings.length >= 1);
    assert.match(body.warnings[0], /exceeds soft limit of 64 bytes/i);
    assert.match(body.warnings[0], /--fields/);
  }
});

test('Layer 1: CLI errors include retryable, hint, suggestedCommand, Levenshtein suggestions, and zero CODE: CODE: double prefix', async () => {
  const catalog = buildUnifiedCatalog();

  // 1. Retryable error carries retryable=true, hint, suggestedCommand
  const conflictSanitized = sanitizeCliError(
    createOperationError('APP_RUNNING_WRITE_BLOCKED', 'APP_RUNNING_WRITE_BLOCKED: Desktop app is running'),
  );
  assert.equal(conflictSanitized.retryable, true);
  assert.ok(conflictSanitized.hint && conflictSanitized.hint.includes('--allow-parallel'));
  assert.ok(conflictSanitized.suggestedCommand && conflictSanitized.suggestedCommand.includes('--allow-parallel'));

  // 2. Human error output strips duplicate `CODE: CODE:` prefix
  const humanErr = formatHumanError(
    Object.assign(new Error('NOTE_ANCHOR_MISSING: NOTE_ANCHOR_MISSING: missing anchor a-1'), {
      code: 'NOTE_ANCHOR_MISSING',
      details: { noteId: 'note-1' },
    }),
  );
  assert.equal(humanErr.includes('NOTE_ANCHOR_MISSING: NOTE_ANCHOR_MISSING:'), false);
  assert.match(humanErr, /^Error \[NOTE_ANCHOR_MISSING\] \(exit 1\): missing anchor a-1/m);
  assert.match(humanErr, /^Hint:/m);
  assert.match(humanErr, /^Suggested:\s+pq note get note-1 --json/m);

  // 3. Levenshtein suggestions for unknown group, unknown command, and unknown flag
  {
    const stdout = createMemoryStream();
    const res = await runCli(['papr', 'search', '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'UNKNOWN_GROUP');
    assert.equal(body.error.retryable, false);
    assert.ok(Array.isArray(body.error.suggestions) && body.error.suggestions.includes('paper'));
  }

  {
    const stdout = createMemoryStream();
    const res = await runCli(['paper', 'serch', '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'UNKNOWN_COMMAND');
    assert.ok(Array.isArray(body.error.suggestions) && body.error.suggestions.includes('pq paper search'));
  }

  {
    const stdout = createMemoryStream();
    const res = await runCli(['paper', 'search', '--limt', '5', '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'INVALID_ARGS');
    assert.ok(Array.isArray(body.error.suggestions) && body.error.suggestions.includes('--limit'));
  }
});

test('Layer 1: pq session (status/use/clear/history) atomic persistence, @paper/@note/@cat expansion, and SESSION_CONTEXT_EMPTY', async () => {
  const dataDir = createTempDir('session-unit');
  const sessionName = 'agent-alpha';

  let receivedArgs: Record<string, any> = {};
  const echoOp = defineOperation({
    operationId: 'demo.inspect',
    domain: 'demo',
    readOnly: true,
    writeClass: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string' },
        noteId: { type: 'string' },
        categoryId: { type: 'string' },
      },
    },
    mcpMeta: { name: 'demo_inspect', description: 'Inspect IDs', annotations: { readOnlyHint: true } },
    cliMeta: {
      path: ['demo', 'inspect'],
      summary: 'Inspect entity IDs',
      positionals: [{ name: 'paperId', required: true }],
    },
    handler: async (_ctx: any, input: any) => {
      receivedArgs = { ...input };
      return receivedArgs;
    },
  });
  const catalog = createOperationCatalog([echoOp]);

  // 1. Initial empty status
  {
    const stdout = createMemoryStream();
    const res = await runCli(['session', 'status', '--data-dir', dataDir, '--session', sessionName, '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.data.sessionName, sessionName);
    assert.equal(body.data.activePaperId, null);
    assert.equal(body.data.activeNoteId, null);
  }

  // 2. Using @paper before binding fails with SESSION_CONTEXT_EMPTY (exit 2)
  {
    const stdout = createMemoryStream();
    const res = await runCli(['demo', 'inspect', '@paper', '--data-dir', dataDir, '--session', sessionName, '--json'], {
      catalog,
      service: {},
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.INVALID_ARGS);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.error.code, 'SESSION_CONTEXT_EMPTY');
    assert.ok(body.error.hint && body.error.hint.includes('pq session use'));
  }

  // 3. Bind paper, note, category via `pq session use`
  for (const args of [
    ['session', 'use', 'paper', 'paper_101', 'Aero Paper', '--data-dir', dataDir, '--session', sessionName, '--json'],
    ['session', 'use', 'note', 'note_202', 'Reading Card', '--data-dir', dataDir, '--session', sessionName, '--json'],
    ['session', 'use', 'category', 'cat_303', '--data-dir', dataDir, '--session', sessionName, '--json'],
  ]) {
    const stdout = createMemoryStream();
    const res = await runCli(args, {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
  }

  // Verify atomic persistence left zero temp files behind
  const sessionsDir = path.join(dataDir, '.cli-sessions');
  const sessionFiles = fs.readdirSync(sessionsDir);
  assert.deepEqual(sessionFiles, [`${sessionName}.json`]);

  // 4. Expand @paper, @note, and --category-id=@cat cleanly
  {
    const stdout = createMemoryStream();
    const res = await runCli(
      ['demo', 'inspect', '@paper', '--note-id', '@note', '--category-id=@cat', '--data-dir', dataDir, '--session', sessionName, '--json'],
      {
        catalog,
        service: {},
        stdout,
        stderr: createMemoryStream(),
        signalTarget: null,
      },
    );
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    assert.deepEqual(receivedArgs, {
      paperId: 'paper_101',
      noteId: 'note_202',
      categoryId: 'cat_303',
    });
  }

  // 5. History recording & retrieval via `pq session history`
  recordSessionHistory(dataDir, sessionName, { command: 'paper search "rotor"', ok: true, exitCode: 0 });
  recordSessionHistory(dataDir, sessionName, { command: 'note get @note', ok: true, exitCode: 0 });
  {
    const stdout = createMemoryStream();
    const res = await runCli(['session', 'history', '--limit', '1', '--data-dir', dataDir, '--session', sessionName, '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.data.count, 1);
    assert.equal(body.data.history[0].command, 'note get @note');
  }

  // 6. Selective `clear paper` keeps note, then `clear all` resets everything
  {
    const stdout = createMemoryStream();
    const res = await runCli(['session', 'clear', 'paper', '--data-dir', dataDir, '--session', sessionName, '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.data.activePaperId, null);
    assert.equal(body.data.activeNoteId, 'note_202');
  }

  {
    const stdout = createMemoryStream();
    const res = await runCli(['session', 'clear', 'all', '--data-dir', dataDir, '--session', sessionName, '--json'], {
      catalog,
      stdout,
      stderr: createMemoryStream(),
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.data.activeNoteId, null);
    assert.equal(body.data.activeCategoryId, null);
  }
});

test('Layer 1: doctor env detects PATH shadowing and setupShim.installPairedShims guards third-party files and writes valid paired shims', async () => {
  const baseDir = createTempDir('doctor-shim-unit');
  const posixOnlyBin = path.join(baseDir, 'local-bin');
  const otherBin = path.join(baseDir, 'other-bin');
  const fakeInstall = path.join(baseDir, 'Programs', 'PaperQuay');
  const shimTarget = path.join(baseDir, 'shim-target');
  fs.mkdirSync(posixOnlyBin, { recursive: true });
  fs.mkdirSync(otherBin, { recursive: true });
  fs.mkdirSync(fakeInstall, { recursive: true });
  fs.mkdirSync(shimTarget, { recursive: true });

  // Extensionless POSIX `pq` shim without sibling `pq.cmd`
  fs.writeFileSync(
    path.join(posixOnlyBin, 'pq'),
    '#!/bin/sh\n# paperquay-managed-shim\nexec node "paperquay-cli.cjs" "$@"\n',
    'utf8',
  );
  // Third-party conflicting `pq.cmd`
  fs.writeFileSync(
    path.join(otherBin, 'pq.cmd'),
    '@echo off\r\necho third-party-pq-tool\r\n',
    'utf8',
  );
  // Installed PaperQuay `pq.cmd`
  fs.copyFileSync(path.resolve('packaging', 'wrappers', 'pq.cmd'), path.join(fakeInstall, 'pq.cmd'));

  // 1. Detect SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM on synthetic Windows PATH
  const envExtShadow = inspectCliEnvironment({
    repoRoot: path.resolve('.'),
    appPath: path.resolve('.'),
    platform: 'win32',
    probeVersion: false,
    env: { PATH: `${posixOnlyBin};${fakeInstall}` },
  });
  assert.ok(
    envExtShadow.issueCodes.includes('SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM'),
    `Expected SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM, got ${JSON.stringify(envExtShadow.issueCodes)}`,
  );

  // Also verify via `pq doctor env --json` on Windows
  if (process.platform === 'win32') {
    const stdout = createMemoryStream();
    const res = await runCli(['doctor', 'env', '--json'], {
      stdout,
      stderr: createMemoryStream(),
      env: { ...process.env, PATH: `${posixOnlyBin};${fakeInstall}` },
      signalTarget: null,
    });
    assert.equal(res.exitCode, CLI_EXIT_CODES.OK);
    const body = JSON.parse(stdout.toString());
    assert.equal(body.ok, true);
    assert.ok(body.data.issueCodes.includes('SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM'));
  }

  // 2. Detect SHADOWED_BY_OTHER_PQ when an unrelated third-party pq.cmd precedes PaperQuay
  const envOtherShadow = inspectCliEnvironment({
    repoRoot: path.resolve('.'),
    appPath: path.resolve('.'),
    platform: 'win32',
    probeVersion: false,
    env: { PATH: `${otherBin};${fakeInstall}` },
  });
  assert.ok(
    envOtherShadow.issueCodes.includes('SHADOWED_BY_OTHER_PQ'),
    `Expected SHADOWED_BY_OTHER_PQ, got ${JSON.stringify(envOtherShadow.issueCodes)}`,
  );

  // 3. setupShim.installPairedShims refuses unmanaged third-party file without force: true (and leaves no partial write)
  const thirdPartyPq = path.join(shimTarget, 'pq');
  fs.writeFileSync(thirdPartyPq, '#!/bin/sh\necho unrelated-third-party\n', 'utf8');
  assert.throws(
    () =>
      setupShim.installPairedShims({
        targetDir: shimTarget,
        wrapperPath: path.join(fakeInstall, 'pq.cmd'),
        cliEntry: path.resolve('bin', 'paperquay-cli.cjs'),
        platform: 'win32',
        force: false,
      }),
    (err: any) => err?.code === 'UNMANAGED_BINARY_EXISTS',
  );
  assert.equal(
    fs.existsSync(path.join(shimTarget, 'pq.cmd')),
    false,
    'Refusal must abort before writing any partial sibling shim',
  );

  // 4. With force: true, writes valid paired pq.cmd (no BOM, no chcp, DisableDelayedExpansion) + LF POSIX pq
  const installRes = setupShim.installPairedShims({
    targetDir: shimTarget,
    wrapperPath: path.join(fakeInstall, 'pq.cmd'),
    cliEntry: path.resolve('bin', 'paperquay-cli.cjs'),
    platform: 'win32',
    force: true,
  });
  assert.equal(installRes.ok, true);
  assert.equal(installRes.changed, true);

  const cmdBytes = fs.readFileSync(path.join(shimTarget, 'pq.cmd'));
  const cmdText = cmdBytes.toString('utf8');
  assert.equal(cmdBytes[0] === 0xef && cmdBytes[1] === 0xbb && cmdBytes[2] === 0xbf, false, 'pq.cmd must not have BOM');
  assert.equal(/\bchcp\b/i.test(cmdText), false, 'pq.cmd must NEVER invoke chcp');
  assert.match(cmdText, /setlocal\s+DisableDelayedExpansion/i);
  assert.match(cmdText, /:: paperquay-managed-shim/);

  const posixBytes = fs.readFileSync(path.join(shimTarget, 'pq'));
  const posixText = posixBytes.toString('utf8');
  assert.equal(posixText.startsWith('#!/bin/sh\n'), true, 'POSIX pq shim must start with #!/bin/sh and LF');
  assert.equal(posixText.includes('\r\n'), false, 'POSIX pq shim must use LF only');
  assert.match(posixText, /# paperquay-managed-shim/);
});
