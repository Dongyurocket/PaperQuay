'use strict';

/**
 * PaperQuay `pq` CLI Adapter (D7).
 *
 * Thin transport adapter over the Transport-Neutral Operation Catalog
 * (`electron/core/buildUnifiedCatalog.cjs`):
 * - Parses `pq <group> <action> [--flag value] [--input-json <json|@file>]
 *   [--data-dir <dir>] [--allow-parallel] [--password-stdin] [--json] [--jsonl]
 *   [--help] [--version]` plus `pq capabilities` and `pq list-commands`.
 * - Enforces zero plaintext `--password` on argv (rejects with `INVALID_ARGS`)
 *   and supports `--password-stdin` or hidden terminal input for `backup export`.
 * - Enforces deterministic `SIGINT` / `SIGTERM` graceful cancellation:
 *   1) abort signal -> 2) wait for active short non-interruptible transaction ->
 *   3) emit terminal event/job state -> 4) clean up session temp staging ->
 *   5) release cross-process leases & close service -> 6) exit code 130.
 */

const fs = require('node:fs');
const {
  CLI_EXIT_CODES,
  createOperationError,
} = require('../core/operationCatalog.cjs');
const {
  MCP_ONLY_PARAM_NAMES,
  buildUnifiedCatalog,
  toKebabCase,
} = require('../core/buildUnifiedCatalog.cjs');
const {
  formatGroupHelp,
  formatHumanCapabilities,
  formatHumanCommandList,
  formatHumanError,
  formatHumanResult,
  formatJsonError,
  formatJsonSuccess,
  formatJsonlEvent,
  formatOperationHelp,
  formatRootHelp,
  sanitizeCliError,
  stripUtf8Bom,
} = require('./formatters.cjs');

/** @type {ReadonlySet<string>} */
const FORBIDDEN_MCP_CLI_FLAGS = new Set([
  ...MCP_ONLY_PARAM_NAMES.map((name) => name.toLowerCase()),
  ...MCP_ONLY_PARAM_NAMES.map((name) => toKebabCase(name)),
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Read package.json version without throwing if unavailable.
 * @returns {string}
 */
function readCliVersion() {
  try {
    const pkg = require('../../package.json');
    return typeof pkg?.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Check whether an operation is the encrypted backup export command.
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @returns {boolean}
 */
function isBackupExportOperation(op) {
  const cliKey = op.cliMeta.path.join(' ');
  return (
    op.operationId === 'backup.export' ||
    op.mcpMeta.name === 'export_backup' ||
    cliKey === 'backup export'
  );
}

/**
 * Read all UTF-8 text from a readable stream (used for `--password-stdin`).
 * @param {NodeJS.ReadableStream} stream
 * @returns {Promise<string>}
 */
function readStreamUtf8(stream) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    const onData = (/** @type {Buffer | string} */ chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onError = (/** @type {Error} */ err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    if (typeof /** @type {any} */ (stream).resume === 'function') {
      /** @type {any} */ (stream).resume();
    }
  });
}

/**
 * Prompt for a password interactively without echoing characters to the terminal.
 * Prompt text is written to stderr so stdout stays clean.
 *
 * @param {NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void }} stdin
 * @param {{ write: (chunk: string) => unknown }} stderr
 * @param {string} [promptText]
 * @returns {Promise<string>}
 */
function readHiddenPasswordFromTty(stdin, stderr, promptText = 'Backup encryption password: ') {
  return new Promise((resolve, reject) => {
    if (!stdin || !stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      reject(
        createOperationError(
          'SECURE_CREDENTIAL_REQUIRED',
          'Interactive TTY is unavailable; pass --password-stdin or --credential-ref.',
          { exitCode: CLI_EXIT_CODES.AUTH_OR_SECRET },
        ),
      );
      return;
    }

    stderr.write(promptText);
    const previousRaw = Boolean(/** @type {any} */ (stdin).isRaw);
    let value = '';

    const finish = (/** @type {Error | null} */ err, /** @type {string} */ result = '') => {
      try {
        stdin.setRawMode?.(previousRaw);
      } catch {}
      stdin.removeListener('data', onData);
      stdin.removeListener('error', onError);
      try {
        /** @type {any} */ (stdin).pause?.();
      } catch {}
      stderr.write('\n');
      if (err) reject(err);
      else resolve(result);
    };

    const onError = (/** @type {Error} */ err) => finish(err);
    const onData = (/** @type {Buffer | string} */ chunk) => {
      const str = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      for (const ch of str) {
        if (ch === '\u0003') {
          finish(
            createOperationError('INTERRUPTED', 'Password prompt cancelled by user', {
              exitCode: CLI_EXIT_CODES.INTERRUPTED,
            }),
          );
          return;
        }
        if (ch === '\r' || ch === '\n') {
          finish(null, value);
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };

    try {
      stdin.setRawMode(true);
    } catch {}
    stdin.on('data', onData);
    stdin.on('error', onError);
    if (typeof /** @type {any} */ (stdin).resume === 'function') {
      /** @type {any} */ (stdin).resume();
    }
  });
}

/**
 * Parse a JSON string or `@file` reference into a plain object.
 * @param {string} spec
 * @param {string} [flagName]
 * @returns {unknown}
 */
function parseJsonOrAtFile(spec, flagName = '--input-json') {
  const raw = String(spec ?? '').trim();
  if (!raw) {
    throw createOperationError('INVALID_ARGS', `${flagName} requires a JSON value or @file path`);
  }

  let text = raw;
  if (raw.startsWith('@')) {
    const filePath = raw.slice(1).trim();
    if (!filePath) {
      throw createOperationError('INVALID_ARGS', `${flagName} @file path cannot be empty`);
    }
    try {
      text = stripUtf8Bom(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      throw createOperationError(
        'INVALID_ARGS',
        `Failed to read ${flagName} file "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
        { filePath },
      );
    }
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw createOperationError(
      'INVALID_ARGS',
      `Invalid JSON for ${flagName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Parse a raw boolean token.
 * @param {string} raw
 * @param {string} flagName
 * @returns {boolean}
 */
function parseBooleanValue(raw, flagName) {
  const lower = String(raw).trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw createOperationError(
    'INVALID_ARGS',
    `Flag --${flagName} expects a boolean value (true/false), got "${raw}"`,
    { flag: flagName },
  );
}

/**
 * Parse a raw numeric token according to schema (`integer` vs `number`).
 * @param {string} raw
 * @param {boolean} requireInteger
 * @param {string} flagName
 * @returns {number}
 */
function parseNumberValue(raw, requireInteger, flagName) {
  const trimmed = String(raw).trim();
  if (!trimmed) {
    throw createOperationError('INVALID_ARGS', `Flag --${flagName} requires a number`, { flag: flagName });
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw createOperationError(
      'INVALID_ARGS',
      `Flag --${flagName} expects a valid number, got "${raw}"`,
      { flag: flagName },
    );
  }
  if (requireInteger && !Number.isSafeInteger(num)) {
    throw createOperationError(
      'INVALID_ARGS',
      `Flag --${flagName} expects an integer, got "${raw}"`,
      { flag: flagName },
    );
  }
  return num;
}

/**
 * Coerce a CLI string value into the type expected by a JSON Schema property.
 * @param {string} rawValue
 * @param {Record<string, any>} propSchema
 * @param {string} flagName
 * @returns {unknown}
 */
function coerceFlagValue(rawValue, propSchema, flagName) {
  const types = Array.isArray(propSchema?.type) ? propSchema.type : [propSchema?.type];

  if (types.includes('object') && !types.includes('string')) {
    return parseJsonOrAtFile(rawValue, `--${flagName}`);
  }
  if (types.includes('array')) {
    const trimmed = String(rawValue).trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('@')) {
      const parsed = parseJsonOrAtFile(trimmed, `--${flagName}`);
      if (!Array.isArray(parsed)) {
        throw createOperationError('INVALID_ARGS', `Flag --${flagName} expects a JSON array`, { flag: flagName });
      }
      return parsed;
    }
    const itemType = propSchema?.items?.type;
    const parts = trimmed === '' ? [] : trimmed.split(',').map((item) => item.trim()).filter(Boolean);
    if (itemType === 'integer' || itemType === 'number') {
      return parts.map((item) => parseNumberValue(item, itemType === 'integer', flagName));
    }
    if (itemType === 'boolean') {
      return parts.map((item) => parseBooleanValue(item, flagName));
    }
    if (types.includes('string') && parts.length === 1 && !trimmed.includes(',')) {
      return parts[0];
    }
    return parts;
  }
  if (types.includes('boolean') && types.length === 1) {
    return parseBooleanValue(rawValue, flagName);
  }
  if (types.includes('integer') && !types.includes('string')) {
    return parseNumberValue(rawValue, true, flagName);
  }
  if (types.includes('number') && !types.includes('string')) {
    return parseNumberValue(rawValue, false, flagName);
  }
  if (types.includes('object') && (String(rawValue).trim().startsWith('{') || String(rawValue).trim().startsWith('@'))) {
    return parseJsonOrAtFile(rawValue, `--${flagName}`);
  }
  return rawValue;
}

/**
 * Scan raw argv to separate global CLI options from command tokens while
 * rejecting forbidden flags (`--password`, `--allow-while-app-running`) early.
 *
 * @param {readonly string[]} argv
 */
function extractGlobalOptions(argv) {
  const tokens = Array.isArray(argv) ? argv.map((arg) => String(arg)) : [];
  const globalOpts = {
    dataDir: '',
    inputJson: '',
    allowParallel: false,
    passwordStdin: false,
    json: false,
    jsonl: false,
    help: false,
    version: false,
  };
  /** @type {string[]} */
  const rest = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      rest.push(...tokens.slice(i + 1));
      break;
    }

    // Security hard-reject: NEVER allow plaintext --password on argv!
    if (
      token === '--password' ||
      token.startsWith('--password=') ||
      token === '--backup-password' ||
      token.startsWith('--backup-password=')
    ) {
      throw createOperationError(
        'INVALID_ARGS',
        'Plaintext --password on argv is strictly forbidden; use --password-stdin or interactive terminal input.',
        { flag: '--password' },
      );
    }

    // Codex review constraint: reject MCP-only params on CLI argv.
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawFlagName = (eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)).trim();
      const lowerFlag = rawFlagName.toLowerCase();
      if (FORBIDDEN_MCP_CLI_FLAGS.has(lowerFlag) || FORBIDDEN_MCP_CLI_FLAGS.has(toKebabCase(rawFlagName))) {
        throw createOperationError(
          'INVALID_ARGS',
          `MCP-only flag "--${rawFlagName}" is not accepted by CLI; use --allow-parallel instead.`,
          { flag: `--${rawFlagName}` },
        );
      }
    }

    if (token === '-h' || token === '--help') {
      globalOpts.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      globalOpts.version = true;
      continue;
    }
    if (token === '--json') {
      globalOpts.json = true;
      continue;
    }
    if (token === '--jsonl') {
      globalOpts.jsonl = true;
      continue;
    }
    if (token === '--allow-parallel') {
      globalOpts.allowParallel = true;
      continue;
    }
    if (token.startsWith('--allow-parallel=')) {
      globalOpts.allowParallel = parseBooleanValue(token.slice('--allow-parallel='.length), 'allow-parallel');
      continue;
    }
    if (token === '--password-stdin') {
      globalOpts.passwordStdin = true;
      continue;
    }
    if (token === '--data-dir') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--data-dir requires a directory path');
      }
      globalOpts.dataDir = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith('--data-dir=')) {
      globalOpts.dataDir = token.slice('--data-dir='.length);
      continue;
    }
    if (token === '--input-json') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--input-json requires a JSON string or @file path');
      }
      globalOpts.inputJson = tokens[i + 1];
      i += 1;
      continue;
    }
    if (token.startsWith('--input-json=')) {
      globalOpts.inputJson = token.slice('--input-json='.length);
      continue;
    }

    rest.push(token);
  }

  if (globalOpts.json && globalOpts.jsonl) {
    throw createOperationError('INVALID_ARGS', '--json and --jsonl are mutually exclusive');
  }

  return { globalOpts, rest };
}

/**
 * Resolve `<group> <action>` against the Operation Catalog, including ergonomic
 * shorthand `pq <group> <sub-action>` -> `pq <group> manage --action <sub-action>`
 * when no direct command matches and `<group> manage` accepts that enum action.
 *
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {string} group
 * @param {string} action
 * @returns {{
 *   operation: import('../core/operationCatalog.cjs').NormalizedOperationDefinition;
 *   presetInput: Record<string, unknown>;
 * } | null}
 */
function resolveOperationRoute(catalog, group, action) {
  const direct = catalog.getByCliPath([group, action]);
  if (direct) {
    return { operation: direct, presetInput: {} };
  }

  const manageOp = catalog.getByCliPath([group, 'manage']);
  if (manageOp) {
    const props = isPlainObject(manageOp.inputSchema?.properties)
      ? manageOp.inputSchema.properties
      : {};
    const actionProp = isPlainObject(props.action) ? props.action : null;
    const allowedActions = Array.isArray(actionProp?.enum) ? actionProp.enum : [];
    const normalizedAction = action.replace(/-/g, '_');
    if (allowedActions.includes(action)) {
      return { operation: manageOp, presetInput: { action } };
    }
    if (allowedActions.includes(normalizedAction)) {
      return { operation: manageOp, presetInput: { action: normalizedAction } };
    }
  }

  return null;
}

/**
 * Parse operation-specific flags and positionals into an input payload object.
 *
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @param {readonly string[]} tokens
 * @param {{ inputJson?: string; presetInput?: Record<string, unknown> }} [options]
 * @returns {Record<string, any>}
 */
function parseOperationArgs(op, tokens, options = {}) {
  const properties = isPlainObject(op.inputSchema?.properties) ? op.inputSchema.properties : {};
  /** @type {Map<string, { paramName: string; schema: Record<string, any> }>} */
  const flagLookup = new Map();

  for (const [paramName, rawSchema] of Object.entries(properties)) {
    if (MCP_ONLY_PARAM_NAMES.includes(paramName)) continue;
    const schema = isPlainObject(rawSchema) ? rawSchema : {};
    const kebab = toKebabCase(paramName);
    flagLookup.set(kebab, { paramName, schema });
    flagLookup.set(paramName, { paramName, schema });
    flagLookup.set(paramName.toLowerCase(), { paramName, schema });
  }

  /** @type {Record<string, any>} */
  const payload = { ...(options.presetInput || {}) };

  if (options.inputJson) {
    const parsedJson = parseJsonOrAtFile(options.inputJson, '--input-json');
    if (!isPlainObject(parsedJson)) {
      throw createOperationError('INVALID_ARGS', '--input-json must resolve to a JSON object');
    }
    for (const forbidden of MCP_ONLY_PARAM_NAMES) {
      if (Object.prototype.hasOwnProperty.call(parsedJson, forbidden)) {
        throw createOperationError(
          'INVALID_ARGS',
          `MCP-only field "${forbidden}" is not accepted in --input-json; use --allow-parallel instead.`,
          { field: forbidden },
        );
      }
    }
    if (isBackupExportOperation(op) && Object.prototype.hasOwnProperty.call(parsedJson, 'password')) {
      throw createOperationError(
        'INVALID_ARGS',
        'Plaintext "password" in --input-json is forbidden for backup export; use --password-stdin.',
        { field: 'password' },
      );
    }
    Object.assign(payload, parsedJson);
  }

  /** @type {string[]} */
  const positionals = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }

    if (!token.startsWith('--') || token === '--') {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const rawName = (eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)).trim();
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    // Support `--no-<flag>` for boolean properties.
    let negated = false;
    let lookupKey = rawName;
    if (rawName.startsWith('no-') && !flagLookup.has(rawName) && !flagLookup.has(rawName.toLowerCase())) {
      const positive = rawName.slice(3);
      if (flagLookup.has(positive) || flagLookup.has(positive.toLowerCase())) {
        negated = true;
        lookupKey = positive;
      }
    }

    const entry = flagLookup.get(lookupKey) || flagLookup.get(lookupKey.toLowerCase());
    if (!entry) {
      throw createOperationError(
        'INVALID_ARGS',
        `Unknown flag "--${rawName}" for command "pq ${op.cliMeta.path.join(' ')}"`,
        {
          flag: `--${rawName}`,
          command: op.cliMeta.path.join(' '),
          availableFlags: Object.keys(properties).map((k) => `--${toKebabCase(k)}`),
        },
      );
    }

    const { paramName, schema } = entry;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const isPureBoolean = types.includes('boolean') && types.length === 1;

    if (negated) {
      if (!isPureBoolean) {
        throw createOperationError(
          'INVALID_ARGS',
          `Flag "--${rawName}" cannot negate non-boolean parameter "${paramName}"`,
          { flag: `--${rawName}` },
        );
      }
      payload[paramName] = false;
      continue;
    }

    if (isPureBoolean) {
      if (inlineValue !== undefined) {
        payload[paramName] = parseBooleanValue(inlineValue, rawName);
      } else if (
        i + 1 < tokens.length &&
        (tokens[i + 1] === 'true' || tokens[i + 1] === 'false')
      ) {
        payload[paramName] = tokens[i + 1] === 'true';
        i += 1;
      } else {
        payload[paramName] = true;
      }
      continue;
    }

    let rawValue = inlineValue;
    if (rawValue === undefined) {
      if (i + 1 >= tokens.length) {
        throw createOperationError(
          'INVALID_ARGS',
          `Flag "--${rawName}" requires a value`,
          { flag: `--${rawName}` },
        );
      }
      rawValue = tokens[i + 1];
      i += 1;
    }

    const coerced = coerceFlagValue(rawValue, schema, rawName);
    if (types.includes('array') && Array.isArray(coerced)) {
      const existing = Array.isArray(payload[paramName]) ? payload[paramName] : [];
      payload[paramName] = [...existing, ...coerced];
    } else if (types.includes('array') && Array.isArray(payload[paramName])) {
      payload[paramName] = [...payload[paramName], coerced];
    } else {
      payload[paramName] = coerced;
    }
  }

  // Bind positional arguments using `cliMeta.positionals`.
  const posSpecs = Array.isArray(op.cliMeta.positionals) ? op.cliMeta.positionals : [];
  let posCursor = 0;
  for (const spec of posSpecs) {
    if (posCursor >= positionals.length) break;
    const paramName = spec.name;
    const propSchema = isPlainObject(properties[paramName]) ? properties[paramName] : {};
    if (spec.variadic) {
      const remaining = positionals.slice(posCursor);
      posCursor = positionals.length;
      const existing = Array.isArray(payload[paramName]) ? payload[paramName] : [];
      payload[paramName] = [...existing, ...remaining];
    } else {
      const rawVal = positionals[posCursor];
      posCursor += 1;
      if (payload[paramName] === undefined) {
        payload[paramName] = coerceFlagValue(rawVal, propSchema, paramName);
      }
    }
  }

  if (posCursor < positionals.length) {
    throw createOperationError(
      'INVALID_ARGS',
      `Unexpected positional argument(s): ${positionals.slice(posCursor).join(', ')}`,
      { unexpected: positionals.slice(posCursor), command: op.cliMeta.path.join(' ') },
    );
  }

  return payload;
}

/**
 * Create a graceful cancellation controller enforcing the D7 shutdown sequence:
 *   abort -> await current non-interruptible short transaction ->
 *   emit terminal event/state -> clean up session temp staging ->
 *   release cross-process leases -> return exit code 130.
 *
 * @param {{
 *   gracefulTimeoutMs?: number;
 *   onLifecycleStep?: (step: string) => void;
 * }} [options]
 */
function createGracefulCancellationController(options = {}) {
  const gracefulTimeoutMs = Number.isFinite(options.gracefulTimeoutMs) && Number(options.gracefulTimeoutMs) > 0
    ? Number(options.gracefulTimeoutMs)
    : 5000;
  const onLifecycleStep = typeof options.onLifecycleStep === 'function' ? options.onLifecycleStep : () => {};

  const abortController = new AbortController();
  /** @type {Promise<unknown>} */
  let activeShortTx = Promise.resolve();
  /** @type {Set<string>} */
  const tempPaths = new Set();
  /** @type {Array<() => unknown | Promise<unknown>>} */
  const cleanupHooks = [];
  /** @type {Array<() => unknown | Promise<unknown>>} */
  const leaseReleasers = [];

  let interruptedSignal = '';
  let finalizeStarted = false;

  /**
   * Run a non-interruptible short transaction so cancellation waits for it
   * before tearing down staging and leases.
   * @template T
   * @param {() => T | Promise<T>} fn
   * @returns {Promise<T>}
   */
  function runShortTransaction(fn) {
    const task = Promise.resolve().then(fn);
    activeShortTx = activeShortTx.then(() => task.catch(() => {}));
    return task;
  }

  /** @param {string} filePath */
  function registerTempPath(filePath) {
    if (typeof filePath === 'string' && filePath.trim()) {
      tempPaths.add(filePath.trim());
    }
  }

  /** @param {() => unknown | Promise<unknown>} hook */
  function registerCleanupHook(hook) {
    if (typeof hook === 'function') {
      cleanupHooks.push(hook);
    }
  }

  /** @param {() => unknown | Promise<unknown>} releaser */
  function registerLeaseReleaser(releaser) {
    if (typeof releaser === 'function') {
      leaseReleasers.push(releaser);
    }
  }

  /** @param {string} [signalName] */
  function requestCancel(signalName = 'SIGINT') {
    if (interruptedSignal) return;
    interruptedSignal = signalName;
    onLifecycleStep('abort_triggered');
    const abortErr = createOperationError(
      'INTERRUPTED',
      `Operation interrupted by ${signalName}`,
      { signal: signalName, exitCode: CLI_EXIT_CODES.INTERRUPTED },
    );
    try {
      abortController.abort(abortErr);
    } catch {}
  }

  /**
   * Execute the ordered teardown sequence.
   * @param {{
   *   emitTerminal?: () => void | Promise<void>;
   *   service?: any;
   * }} [teardownOpts]
   */
  async function finalize(teardownOpts = {}) {
    if (finalizeStarted) return;
    finalizeStarted = true;

    // 1. Wait for current non-interruptible short transaction (bounded).
    onLifecycleStep('wait_short_transaction');
    let timer;
    await Promise.race([
      activeShortTx.catch(() => {}),
      new Promise((resolve) => {
        timer = setTimeout(resolve, gracefulTimeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });

    // 2. Write job state / emit terminal error or result event.
    onLifecycleStep('emit_terminal');
    if (typeof teardownOpts.emitTerminal === 'function') {
      await teardownOpts.emitTerminal();
    }

    // 3. Clean up temporary staging files owned by this invocation.
    onLifecycleStep('cleanup_staging');
    for (const filePath of [...tempPaths]) {
      try {
        fs.rmSync(filePath, { recursive: true, force: true });
      } catch {}
      tempPaths.delete(filePath);
    }
    for (const hook of cleanupHooks.splice(0)) {
      try {
        await hook();
      } catch {}
    }

    // 4. Release cross-process leases and close service cleanly.
    onLifecycleStep('release_leases');
    for (const release of leaseReleasers.splice(0)) {
      try {
        await release();
      } catch {}
    }
    if (teardownOpts.service) {
      if (typeof teardownOpts.service.drainBackgroundWork === 'function') {
        try {
          await teardownOpts.service.drainBackgroundWork({ timeoutMs: Math.min(gracefulTimeoutMs, 3000) });
        } catch {}
      }
      if (typeof teardownOpts.service.close === 'function') {
        try {
          teardownOpts.service.close();
        } catch {}
      }
    }
  }

  return {
    signal: abortController.signal,
    get interrupted() {
      return Boolean(interruptedSignal);
    },
    get signalName() {
      return interruptedSignal;
    },
    requestCancel,
    runShortTransaction,
    registerTempPath,
    registerCleanupHook,
    registerLeaseReleaser,
    finalize,
  };
}

/**
 * Inspect `pq capabilities` from Catalog + optional service runtime without exposing secrets.
 *
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {{
 *   profile?: 'full' | 'core';
 *   service?: any;
 *   version?: string;
 * }} [options]
 */
function buildCliCapabilitiesPayload(catalog, options = {}) {
  const profile = options.profile === 'core' ? 'core' : 'full';
  const summary = catalog.summarizeProfile(profile);
  const service = options.service;

  let parallelWriteMode = 'strict';
  if (service && typeof service.isAutonomousParallelWriteEnabled === 'function') {
    parallelWriteMode = service.isAutonomousParallelWriteEnabled() ? 'autonomous' : 'strict';
  }

  let pdfjsAvailable = false;
  try {
    const { resolvePdfJsRuntime } = require('../pdfJsAssets.cjs');
    const resolved = resolvePdfJsRuntime();
    pdfjsAvailable = Boolean(resolved && resolved.pdfModulePath && fs.existsSync(resolved.pdfModulePath));
  } catch {
    pdfjsAvailable = false;
  }

  return {
    version: options.version || readCliVersion(),
    profile: summary.profile,
    toolCount: summary.toolCount,
    operationCount: summary.count,
    readOnlyCount: summary.readOnlyCount,
    writeCount: summary.writeCount,
    toolNamesHash: summary.toolNamesHash,
    parallelWriteMode,
    supportsBatchIndex: catalog.has('rag.index_papers') || Boolean(catalog.getByMcpName('index_papers')),
    rebuildRunnerAvailable: Boolean(service && service.pdfRebuildRunner),
    pdfjsAvailable,
    toolNames: [...summary.toolNames],
  };
}

/**
 * Execute a `pq` CLI invocation.
 *
 * @param {readonly string[]} argv
 * @param {{
 *   catalog?: import('../core/operationCatalog.cjs').OperationCatalog;
 *   serviceFactory?: (opts: { dataDir: string; allowParallelWrite?: boolean }) => any;
 *   service?: any;
 *   stdout?: { write: (chunk: string) => unknown };
 *   stderr?: { write: (chunk: string) => unknown };
 *   stdin?: NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };
 *   readHiddenPassword?: (promptText: string) => Promise<string>;
 *   signalTarget?: {
 *     on: (event: string, listener: (...args: any[]) => void) => unknown;
 *     removeListener: (event: string, listener: (...args: any[]) => void) => unknown;
 *   } | null;
 *   gracefulTimeoutMs?: number;
 *   onLifecycleStep?: (step: string) => void;
 *   version?: string;
 * }} [io]
 * @returns {Promise<{ exitCode: number; outputMode: 'human' | 'json' | 'jsonl' | 'help' | 'version' }>}
 */
async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const version = io.version || readCliVersion();
  const catalog = io.catalog || buildUnifiedCatalog();

  /** @type {'human' | 'json' | 'jsonl' | 'help' | 'version'} */
  let outputMode = 'human';

  /**
   * @param {unknown} error
   * @param {{ operationId?: string; command?: string; jsonlStarted?: boolean }} [meta]
   * @returns {number}
   */
  function emitErrorOutput(error, meta = {}) {
    const sanitized = sanitizeCliError(error);
    if (outputMode === 'jsonl') {
      stdout.write(formatJsonlEvent('error', sanitized));
      stderr.write(formatHumanError(sanitized));
    } else if (outputMode === 'json') {
      stdout.write(formatJsonError(sanitized, meta));
    } else {
      stderr.write(formatHumanError(sanitized));
    }
    return sanitized.exitCode;
  }

  let parsed;
  try {
    parsed = extractGlobalOptions(argv);
  } catch (error) {
    // Detect desired structured output mode even when another flag failed.
    if (Array.isArray(argv) && argv.includes('--jsonl') && !argv.includes('--json')) {
      outputMode = 'jsonl';
    } else if (Array.isArray(argv) && argv.includes('--json') && !argv.includes('--jsonl')) {
      outputMode = 'json';
    }
    const exitCode = emitErrorOutput(error);
    return { exitCode, outputMode };
  }

  const { globalOpts, rest } = parsed;
  if (globalOpts.jsonl) outputMode = 'jsonl';
  else if (globalOpts.json) outputMode = 'json';

  // 1. `--version` or `pq version`
  if (globalOpts.version || (rest.length === 1 && rest[0] === 'version')) {
    if (outputMode === 'json') {
      stdout.write(formatJsonSuccess({ version }, { command: 'version' }));
    } else if (outputMode === 'jsonl') {
      stdout.write(formatJsonlEvent('started', { command: 'version' }));
      stdout.write(formatJsonlEvent('result', { ok: true, command: 'version', data: { version } }));
    } else {
      stdout.write(`${version}\n`);
    }
    return { exitCode: CLI_EXIT_CODES.OK, outputMode: outputMode === 'human' ? 'version' : outputMode };
  }

  // 2. Static `--help` or `pq help [group] [action]` (ZERO dynamic settings / secret reads!)
  if (globalOpts.help || rest.length === 0 || rest[0] === 'help') {
    const helpTokens = rest[0] === 'help' ? rest.slice(1) : rest;
    const positionalHelpTokens = helpTokens.filter((t) => !t.startsWith('-'));
    if (positionalHelpTokens.length === 0) {
      stdout.write(formatRootHelp(catalog, { version }));
      return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
    }
    if (positionalHelpTokens.length === 1) {
      const groupName = positionalHelpTokens[0];
      const groupOps = catalog.list().filter((op) => op.cliMeta.path[0] === groupName);
      if (groupOps.length === 0) {
        const exitCode = emitErrorOutput(
          createOperationError('UNKNOWN_GROUP', `Unknown command group: ${groupName}`, { group: groupName }),
        );
        return { exitCode, outputMode };
      }
      stdout.write(formatGroupHelp(catalog, groupName));
      return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
    }
    const route = resolveOperationRoute(catalog, positionalHelpTokens[0], positionalHelpTokens[1]);
    if (!route) {
      const exitCode = emitErrorOutput(
        createOperationError(
          'UNKNOWN_COMMAND',
          `Unknown command: pq ${positionalHelpTokens[0]} ${positionalHelpTokens[1]}`,
          { group: positionalHelpTokens[0], action: positionalHelpTokens[1] },
        ),
      );
      return { exitCode, outputMode };
    }
    stdout.write(formatOperationHelp(route.operation));
    return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
  }

  // 3. Built-in `pq list-commands` (pure Catalog projection, zero secret/config reads)
  if (rest[0] === 'list-commands') {
    try {
      let groupFilter = '';
      let readOnlyOnly = false;
      let writeOnly = false;
      for (let i = 1; i < rest.length; i += 1) {
        const t = rest[i];
        if (t === '--group' && i + 1 < rest.length) {
          groupFilter = rest[i + 1];
          i += 1;
        } else if (t.startsWith('--group=')) {
          groupFilter = t.slice('--group='.length);
        } else if (t === '--read-only') {
          readOnlyOnly = true;
        } else if (t === '--write-only') {
          writeOnly = true;
        } else {
          throw createOperationError('INVALID_ARGS', `Unknown flag for list-commands: ${t}`, { flag: t });
        }
      }
      if (readOnlyOnly && writeOnly) {
        throw createOperationError('INVALID_ARGS', '--read-only and --write-only are mutually exclusive');
      }

      const entries = catalog
        .list()
        .filter((op) => !groupFilter || op.cliMeta.path[0] === groupFilter)
        .filter((op) => !readOnlyOnly || op.readOnly)
        .filter((op) => !writeOnly || !op.readOnly)
        .map((op) => ({
          command: op.cliMeta.path.join(' '),
          operationId: op.operationId,
          mcpTool: op.mcpMeta.name,
          domain: op.domain,
          readOnly: op.readOnly,
          writeClass: op.writeClass,
          supportsJsonl: op.cliMeta.supportsJsonl,
          summary: op.cliMeta.summary,
        }))
        .sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));

      const data = { count: entries.length, commands: entries };
      if (outputMode === 'json') {
        stdout.write(formatJsonSuccess(data, { command: 'list-commands' }));
      } else if (outputMode === 'jsonl') {
        stdout.write(formatJsonlEvent('started', { command: 'list-commands' }));
        stdout.write(formatJsonlEvent('result', { ok: true, command: 'list-commands', data }));
      } else {
        stdout.write(formatHumanCommandList(entries));
      }
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'list-commands' });
      return { exitCode, outputMode };
    }
  }

  // Helper to instantiate service lazily ONLY when actually needed.
  /** @type {any} */
  let ownedService = null;
  function acquireService() {
    if (io.service) return io.service;
    if (ownedService) return ownedService;
    if (typeof io.serviceFactory === 'function') {
      ownedService = io.serviceFactory({
        dataDir: globalOpts.dataDir,
        ...(globalOpts.allowParallel ? { allowParallelWrite: true } : {}),
      });
      return ownedService;
    }
    const { PaperQuayKnowledgeService } = require('../mcp/knowledgeMcpService.cjs');
    ownedService = new PaperQuayKnowledgeService({
      dataDir: globalOpts.dataDir,
      ...(globalOpts.allowParallel ? { allowParallelWrite: true } : {}),
    });
    return ownedService;
  }

  // 4. Built-in `pq capabilities`
  if (rest[0] === 'capabilities') {
    try {
      /** @type {'full' | 'core'} */
      let profile = 'full';
      for (let i = 1; i < rest.length; i += 1) {
        const t = rest[i];
        if (t === '--profile' && i + 1 < rest.length) {
          const val = rest[i + 1];
          if (val !== 'full' && val !== 'core') {
            throw createOperationError('INVALID_ARGS', `--profile must be 'full' or 'core', got "${val}"`);
          }
          profile = val;
          i += 1;
        } else if (t.startsWith('--profile=')) {
          const val = t.slice('--profile='.length);
          if (val !== 'full' && val !== 'core') {
            throw createOperationError('INVALID_ARGS', `--profile must be 'full' or 'core', got "${val}"`);
          }
          profile = val;
        } else {
          throw createOperationError('INVALID_ARGS', `Unknown flag for capabilities: ${t}`, { flag: t });
        }
      }

      const svc = acquireService();
      const capabilities = buildCliCapabilitiesPayload(catalog, {
        profile,
        service: svc,
        version,
      });

      if (outputMode === 'json') {
        stdout.write(formatJsonSuccess(capabilities, { command: 'capabilities' }));
      } else if (outputMode === 'jsonl') {
        stdout.write(formatJsonlEvent('started', { command: 'capabilities' }));
        stdout.write(formatJsonlEvent('result', { ok: true, command: 'capabilities', data: capabilities }));
      } else {
        stdout.write(formatHumanCapabilities(capabilities));
      }
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'capabilities' });
      return { exitCode, outputMode };
    } finally {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
      }
    }
  }

  // 5. Resolve `<group> <action>` operation from Catalog
  const group = rest[0];
  const action = rest[1];
  const knownGroups = new Set(catalog.list().map((op) => op.cliMeta.path[0]));
  if (!knownGroups.has(group)) {
    const exitCode = emitErrorOutput(
      createOperationError('UNKNOWN_GROUP', `Unknown command group "${group}". Run "pq --help" to list groups.`, {
        group,
      }),
    );
    return { exitCode, outputMode };
  }
  if (!action || action.startsWith('-')) {
    const exitCode = emitErrorOutput(
      createOperationError('INVALID_ARGS', `Missing action for group "${group}". Run "pq ${group} --help".`, {
        group,
      }),
    );
    return { exitCode, outputMode };
  }

  const route = resolveOperationRoute(catalog, group, action);
  if (!route) {
    const exitCode = emitErrorOutput(
      createOperationError(
        'UNKNOWN_COMMAND',
        `Unknown command "pq ${group} ${action}". Run "pq ${group} --help" to list actions.`,
        { group, action },
      ),
    );
    return { exitCode, outputMode };
  }

  const op = route.operation;
  const commandLabel = op.cliMeta.path.join(' ');
  const opTokens = rest.slice(2);

  /** @type {Record<string, any>} */
  let inputPayload;
  try {
    inputPayload = parseOperationArgs(op, opTokens, {
      inputJson: globalOpts.inputJson,
      presetInput: route.presetInput,
    });
  } catch (error) {
    const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
    return { exitCode, outputMode };
  }

  // 6. Backup export password handling (`--password-stdin` or hidden TTY prompt; NEVER argv)
  /** @type {(() => string) | undefined} */
  let passwordProvider;
  if (globalOpts.passwordStdin && !isBackupExportOperation(op)) {
    const exitCode = emitErrorOutput(
      createOperationError(
        'INVALID_ARGS',
        '--password-stdin is only supported with "pq backup export"',
        { command: commandLabel },
      ),
      { operationId: op.operationId, command: commandLabel },
    );
    return { exitCode, outputMode };
  }

  if (isBackupExportOperation(op)) {
    try {
      const hasCredentialRef = typeof inputPayload.credentialRef === 'string' && inputPayload.credentialRef.trim().length > 0;
      if (globalOpts.passwordStdin) {
        const rawStdin = await readStreamUtf8(stdin);
        const password = rawStdin.replace(/\r?\n$/, '');
        if (!password) {
          throw createOperationError(
            'INVALID_ARGS',
            'Backup password read from stdin cannot be empty.',
          );
        }
        passwordProvider = () => password;
      } else if (!hasCredentialRef) {
        if (typeof io.readHiddenPassword === 'function') {
          const password = await io.readHiddenPassword('Backup encryption password: ');
          if (!password) {
            throw createOperationError('INVALID_ARGS', 'Backup password cannot be empty.');
          }
          passwordProvider = () => password;
        } else if (stdin && stdin.isTTY) {
          const password = await readHiddenPasswordFromTty(stdin, stderr);
          if (!password) {
            throw createOperationError('INVALID_ARGS', 'Backup password cannot be empty.');
          }
          passwordProvider = () => password;
        } else {
          throw createOperationError(
            'SECURE_CREDENTIAL_REQUIRED',
            'Backup export requires --password-stdin, an interactive terminal, or --credential-ref.',
            { exitCode: CLI_EXIT_CODES.AUTH_OR_SECRET },
          );
        }
      }
    } catch (error) {
      const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
      return { exitCode, outputMode };
    }
  }

  // 7. Execute operation with graceful SIGINT/SIGTERM cancellation lifecycle
  const cancellation = createGracefulCancellationController({
    gracefulTimeoutMs: io.gracefulTimeoutMs,
    onLifecycleStep: io.onLifecycleStep,
  });

  const signalTarget = io.signalTarget === undefined ? process : io.signalTarget;
  const onSigInt = () => cancellation.requestCancel('SIGINT');
  const onSigTerm = () => cancellation.requestCancel('SIGTERM');

  if (signalTarget && typeof signalTarget.on === 'function') {
    try {
      signalTarget.on('SIGINT', onSigInt);
      signalTarget.on('SIGTERM', onSigTerm);
    } catch {}
  }

  let terminalEmitted = false;
  /** @type {any} */
  let activeService = null;

  try {
    activeService = acquireService();

    if (outputMode === 'jsonl') {
      stdout.write(
        formatJsonlEvent('started', {
          operationId: op.operationId,
          command: commandLabel,
          readOnly: op.readOnly,
        }),
      );
    }

    /** @type {import('../core/operationCatalog.cjs').OperationContext} */
    const ctx = {
      service: activeService,
      transport: 'cli',
      signal: cancellation.signal,
      allowParallel: globalOpts.allowParallel,
      ...(passwordProvider ? { passwordProvider } : {}),
      runShortTransaction: cancellation.runShortTransaction,
      registerTempPath: cancellation.registerTempPath,
      registerCleanupHook: cancellation.registerCleanupHook,
      registerLeaseReleaser: cancellation.registerLeaseReleaser,
      onProgress: (event) => {
        if (outputMode !== 'jsonl') return;
        const payload = event && typeof event === 'object' && 'payload' in event
          ? event.payload
          : event;
        stdout.write(formatJsonlEvent('progress', payload));
      },
    };

    const executionPromise = catalog.execute(op.operationId, ctx, inputPayload);

    // Wait for either completion or abort + grace timeout.
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let abortGraceTimer;

      const onAbort = () => {
        if (settled) return;
        const abortWaitMs = Math.min(Number(io.gracefulTimeoutMs) || 5000, 1500);
        abortGraceTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(
            createOperationError(
              'INTERRUPTED',
              `Operation interrupted by ${cancellation.signalName || 'SIGINT'}`,
              { signal: cancellation.signalName || 'SIGINT', exitCode: CLI_EXIT_CODES.INTERRUPTED },
            ),
          );
        }, abortWaitMs);
        abortGraceTimer.unref?.();
      };

      cancellation.signal.addEventListener('abort', onAbort, { once: true });

      executionPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          if (abortGraceTimer) clearTimeout(abortGraceTimer);
          cancellation.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (abortGraceTimer) clearTimeout(abortGraceTimer);
          cancellation.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });

    await cancellation.finalize({
      service: ownedService,
      emitTerminal: () => {
        if (terminalEmitted) return;
        terminalEmitted = true;
        if (outputMode === 'jsonl') {
          stdout.write(
            formatJsonlEvent('result', {
              ok: true,
              operationId: op.operationId,
              command: commandLabel,
              data: result,
            }),
          );
        } else if (outputMode === 'json') {
          stdout.write(formatJsonSuccess(result, { operationId: op.operationId, command: commandLabel }));
        } else {
          stdout.write(formatHumanResult(result, { operationId: op.operationId, command: commandLabel }));
        }
      },
    });

    return { exitCode: CLI_EXIT_CODES.OK, outputMode };
  } catch (error) {
    const finalError = cancellation.interrupted && sanitizeCliError(error).exitCode !== CLI_EXIT_CODES.INTERRUPTED
      ? createOperationError(
          'INTERRUPTED',
          `Operation interrupted by ${cancellation.signalName || 'SIGINT'}`,
          { signal: cancellation.signalName || 'SIGINT', exitCode: CLI_EXIT_CODES.INTERRUPTED },
        )
      : error;

    /** @type {number} */
    let exitCode = CLI_EXIT_CODES.ERROR;
    await cancellation.finalize({
      service: ownedService,
      emitTerminal: () => {
        if (terminalEmitted) return;
        terminalEmitted = true;
        exitCode = emitErrorOutput(finalError, { operationId: op.operationId, command: commandLabel });
      },
    });

    return { exitCode, outputMode };
  } finally {
    if (signalTarget && typeof signalTarget.removeListener === 'function') {
      try {
        signalTarget.removeListener('SIGINT', onSigInt);
        signalTarget.removeListener('SIGTERM', onSigTerm);
      } catch {}
    }
  }
}

module.exports = {
  buildCliCapabilitiesPayload,
  createGracefulCancellationController,
  extractGlobalOptions,
  parseOperationArgs,
  readHiddenPasswordFromTty,
  resolveOperationRoute,
  runCli,
};
