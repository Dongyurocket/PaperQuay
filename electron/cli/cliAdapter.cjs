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

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  CLI_EXIT_CODES,
  createOperationError,
} = require('../core/operationCatalog.cjs');
const {
  MCP_ONLY_PARAM_NAMES,
  PATH_ARRAY_PARAM_NAMES,
  buildUnifiedCatalog,
  toKebabCase,
} = require('../core/buildUnifiedCatalog.cjs');
const { suggestClosest } = require('../core/errorHints.cjs');
const {
  describeOperation,
  formatDescribeHuman,
  getManageShorthandActions,
} = require('./describe.cjs');
const {
  applyPayloadSizeGuard,
  extractIds,
  formatCompactResult,
  formatGroupHelp,
  formatHumanCapabilities,
  formatHumanCommandList,
  formatHumanError,
  formatJsonError,
  formatJsonSuccess,
  formatJsonlEvent,
  formatOperationHelp,
  formatRawJson,
  formatRootHelp,
  formatTableResult,
  projectFields,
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
 * Parse a JSON string, `@file`, or `-` (stdin) reference into a JavaScript value.
 * @param {string} spec
 * @param {string} [flagName]
 * @param {{ stdinText?: string | null }} [options]
 * @returns {unknown}
 */
function parseJsonOrAtFile(spec, flagName = '--input-json', options = {}) {
  const raw = String(spec ?? '').trim();
  if (!raw) {
    throw createOperationError('INVALID_ARGS', `${flagName} requires a JSON value, @file path, or - (stdin)`);
  }

  let text = raw;
  if (raw === '-') {
    if (typeof options.stdinText !== 'string') {
      throw createOperationError('INVALID_ARGS', `${flagName} "-" requires stdin input`);
    }
    text = stripUtf8Bom(options.stdinText);
  } else if (raw.startsWith('@')) {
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
 * Check whether an operation is the MinerU figure reader command.
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @returns {boolean}
 */
function isMineruFigureOperation(op) {
  const cliKey = op.cliMeta.path.join(' ');
  return (
    op.operationId === 'mineru.figure' ||
    op.mcpMeta.name === 'read_paper_figure' ||
    cliKey === 'mineru figure'
  );
}

/**
 * Determine whether an array parameter carries filesystem paths that must not be comma-split.
 * @param {string} paramName
 * @param {string} flagName
 * @param {string} rawValue
 * @returns {boolean}
 */
function isPathLikeArrayInput(paramName, flagName, rawValue) {
  if (PATH_ARRAY_PARAM_NAMES.includes(paramName)) return true;
  if (PATH_ARRAY_PARAM_NAMES.some((name) => toKebabCase(name) === flagName)) return true;
  const trimmed = String(rawValue || '').trim();
  return /[\\/]/.test(trimmed) || /^[A-Za-z]:/.test(trimmed);
}

/**
 * Coerce a CLI string value into the type expected by a JSON Schema property.
 * @param {string} rawValue
 * @param {Record<string, any>} propSchema
 * @param {string} flagName
 * @param {string} [paramName]
 * @param {{ stdinText?: string | null }} [options]
 * @returns {unknown}
 */
function coerceFlagValue(rawValue, propSchema, flagName, paramName = '', options = {}) {
  const types = Array.isArray(propSchema?.type) ? propSchema.type : [propSchema?.type];

  if (types.includes('null') && String(rawValue).trim().toLowerCase() === 'null') {
    return null;
  }

  if (types.includes('object') && !types.includes('string')) {
    return parseJsonOrAtFile(rawValue, `--${flagName}`, options);
  }
  if (types.includes('array')) {
    const trimmed = String(rawValue).trim();
    if (trimmed === '-' || trimmed.startsWith('[') || trimmed.startsWith('@')) {
      const parsed = parseJsonOrAtFile(trimmed, `--${flagName}`, options);
      if (!Array.isArray(parsed)) {
        throw createOperationError('INVALID_ARGS', `Flag --${flagName} expects a JSON array`, { flag: flagName });
      }
      return parsed;
    }
    const itemType = propSchema?.items?.type;
    if (trimmed === '') return [];
    if (itemType !== 'integer' && itemType !== 'number' && itemType !== 'boolean' && isPathLikeArrayInput(paramName, flagName, trimmed)) {
      return [trimmed];
    }
    const parts = trimmed.split(',').map((item) => item.trim()).filter(Boolean);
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
  if (types.includes('object') && (String(rawValue).trim() === '-' || String(rawValue).trim().startsWith('{') || String(rawValue).trim().startsWith('@'))) {
    return parseJsonOrAtFile(rawValue, `--${flagName}`, options);
  }
  if (types.includes('string')) {
    if (rawValue === '-' && typeof options.stdinText === 'string') {
      return stripUtf8Bom(options.stdinText);
    }
    if (rawValue.startsWith('@') && rawValue.length > 1) {
      const candidatePath = rawValue.slice(1).trim();
      if (candidatePath && fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        return stripUtf8Bom(fs.readFileSync(candidatePath, 'utf8'));
      }
    }
  }
  return rawValue;
}

const VALID_CLI_FORMATS = new Set(['auto', 'table', 'compact', 'json', 'jsonl', 'raw']);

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
    raw: false,
    format: '',
    /** @type {string[]} */
    fields: [],
    idsOnly: false,
    quiet: false,
    stdinIds: false,
    maxOutputBytes: 131072,
    session: '',
    fromPreview: '',
    failFast: false,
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
    if (token === '--raw') {
      globalOpts.raw = true;
      continue;
    }
    if (token === '--ids-only') {
      globalOpts.idsOnly = true;
      continue;
    }
    if (token === '-Q' || token === '--quiet') {
      globalOpts.quiet = true;
      continue;
    }
    if (token === '--stdin-ids') {
      globalOpts.stdinIds = true;
      continue;
    }
    if (token === '--output-format') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--output-format requires a value (auto|table|compact|json|jsonl|raw)');
      }
      const fmt = tokens[i + 1].trim().toLowerCase();
      if (!VALID_CLI_FORMATS.has(fmt)) {
        throw createOperationError('INVALID_ARGS', `Invalid --output-format "${tokens[i + 1]}". Allowed: auto, table, compact, json, jsonl, raw`);
      }
      globalOpts.format = fmt;
      i += 1;
      continue;
    }
    if (token.startsWith('--output-format=')) {
      const fmt = token.slice('--output-format='.length).trim().toLowerCase();
      if (!VALID_CLI_FORMATS.has(fmt)) {
        throw createOperationError('INVALID_ARGS', `Invalid --output-format "${fmt}". Allowed: auto, table, compact, json, jsonl, raw`);
      }
      globalOpts.format = fmt;
      continue;
    }
    if (token === '--format') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--format requires a value (auto|table|compact|json|jsonl|raw)');
      }
      const fmt = tokens[i + 1].trim().toLowerCase();
      if (VALID_CLI_FORMATS.has(fmt)) {
        globalOpts.format = fmt;
        i += 1;
        continue;
      }
      // Operation-level `--format` (e.g. `paper export-citations --format bibtex`, `matrix export --format markdown`).
      rest.push(token, tokens[i + 1]);
      i += 1;
      continue;
    }
    if (token.startsWith('--format=')) {
      const fmt = token.slice('--format='.length).trim().toLowerCase();
      if (VALID_CLI_FORMATS.has(fmt)) {
        globalOpts.format = fmt;
        continue;
      }
      rest.push(token);
      continue;
    }
    if (token === '--fields' || token === '-f') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', `${token} requires a comma-separated list of fields`);
      }
      const nextFields = tokens[i + 1].split(',').map((item) => item.trim()).filter(Boolean);
      globalOpts.fields.push(...nextFields);
      i += 1;
      continue;
    }
    if (token.startsWith('--fields=')) {
      const nextFields = token.slice('--fields='.length).split(',').map((item) => item.trim()).filter(Boolean);
      globalOpts.fields.push(...nextFields);
      continue;
    }
    if (token === '--max-output-bytes') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--max-output-bytes requires a positive integer');
      }
      globalOpts.maxOutputBytes = parseNumberValue(tokens[i + 1], true, 'max-output-bytes');
      i += 1;
      continue;
    }
    if (token.startsWith('--max-output-bytes=')) {
      globalOpts.maxOutputBytes = parseNumberValue(token.slice('--max-output-bytes='.length), true, 'max-output-bytes');
      continue;
    }
    if (token === '--session') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--session requires a session name');
      }
      globalOpts.session = tokens[i + 1].trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--session=')) {
      globalOpts.session = token.slice('--session='.length).trim();
      continue;
    }
    if (token === '--from-preview') {
      if (i + 1 >= tokens.length) {
        throw createOperationError('INVALID_ARGS', '--from-preview requires "last" or a preview ID');
      }
      globalOpts.fromPreview = tokens[i + 1].trim();
      i += 1;
      continue;
    }
    if (token.startsWith('--from-preview=')) {
      globalOpts.fromPreview = token.slice('--from-preview='.length).trim();
      continue;
    }
    if (token === '--fail-fast') {
      globalOpts.failFast = true;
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
        throw createOperationError('INVALID_ARGS', '--input-json requires a JSON string, @file path, or - (stdin)');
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
  if (globalOpts.format === 'jsonl' && globalOpts.json) {
    throw createOperationError('INVALID_ARGS', '--json and --format=jsonl are mutually exclusive');
  }
  if (globalOpts.format === 'json' && globalOpts.jsonl) {
    throw createOperationError('INVALID_ARGS', '--jsonl and --format=json are mutually exclusive');
  }
  if (globalOpts.format === 'jsonl') globalOpts.jsonl = true;
  if (globalOpts.format === 'json') globalOpts.json = true;
  if (globalOpts.format === 'raw') globalOpts.raw = true;

  return { globalOpts, rest };
}

/**
 * Resolve `<group> <action>` against the Operation Catalog, including ergonomic
 * shorthands:
 * - `pq <group> <sub-action>` -> `pq <group> manage --action <sub-action>`
 * - `pq graph relation-<action>` -> `pq graph manage-relation --action <action>`
 * - `pq graph alias-<action>` -> `pq graph manage-author-alias --action <action>`
 *
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {string} group
 * @param {string} action
 * @returns {{
 *   operation: import('../core/operationCatalog.cjs').NormalizedOperationDefinition;
 *   presetInput: Record<string, unknown>;
 *   resolvedPath: readonly string[];
 * } | null}
 */
function resolveOperationRoute(catalog, group, action) {
  const direct = catalog.getByCliPath([group, action]);
  if (direct) {
    return { operation: direct, presetInput: {}, resolvedPath: [group, action] };
  }

  /**
   * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition | undefined} targetOp
   * @param {string} candidateAction
   */
  function matchEnumAction(targetOp, candidateAction) {
    if (!targetOp) return null;
    const props = isPlainObject(targetOp.inputSchema?.properties)
      ? targetOp.inputSchema.properties
      : {};
    const actionProp = isPlainObject(props.action) ? props.action : null;
    const allowedActions = Array.isArray(actionProp?.enum) ? actionProp.enum : [];
    const normalizedAction = candidateAction.replace(/-/g, '_');
    if (allowedActions.includes(candidateAction)) {
      return { operation: targetOp, presetInput: { action: candidateAction }, resolvedPath: [group, action] };
    }
    if (allowedActions.includes(normalizedAction)) {
      return { operation: targetOp, presetInput: { action: normalizedAction }, resolvedPath: [group, action] };
    }
    return null;
  }

  const manageMatch = matchEnumAction(catalog.getByCliPath([group, 'manage']), action);
  if (manageMatch) return manageMatch;

  if (group === 'graph') {
    if (action.startsWith('relation-')) {
      const relMatch = matchEnumAction(catalog.getByCliPath(['graph', 'manage-relation']), action.slice('relation-'.length));
      if (relMatch) return relMatch;
    }
    if (action.startsWith('alias-')) {
      const aliasMatch = matchEnumAction(catalog.getByCliPath(['graph', 'manage-author-alias']), action.slice('alias-'.length));
      if (aliasMatch) return aliasMatch;
    }
  }

  return null;
}

/**
 * List all valid actions (direct + shorthands) within a command group for typo suggestions.
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {string} group
 * @returns {string[]}
 */
function listGroupActionNames(catalog, group) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const op of catalog.list()) {
    if (op.cliMeta.path[0] !== group) continue;
    const action = op.cliMeta.path.slice(1).join(' ');
    if (action) names.add(action);
    if (action === 'manage') {
      for (const sh of getManageShorthandActions(op)) {
        names.add(sh.shorthand);
      }
    }
    if (group === 'graph' && action === 'manage-relation') {
      for (const sh of getManageShorthandActions(op)) {
        names.add(`relation-${sh.shorthand}`);
      }
    }
    if (group === 'graph' && action === 'manage-author-alias') {
      for (const sh of getManageShorthandActions(op)) {
        names.add(`alias-${sh.shorthand}`);
      }
    }
  }
  if (group === 'doctor') names.add('env');
  if (group === 'job') names.add('logs');
  return [...names].sort();
}

/**
 * Check whether tokens or global options request reading from stdin (`-` or `--stdin-ids`).
 * @param {readonly string[]} tokens
 * @param {{ inputJson?: string; stdinIds?: boolean }} globalOpts
 * @returns {boolean}
 */
function needsStdinForArgs(tokens, globalOpts) {
  if (globalOpts.stdinIds) return true;
  if (String(globalOpts.inputJson || '').trim() === '-') return true;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') break;
    if (tok === '-' || tok.endsWith('=-')) return true;
  }
  return false;
}

/**
 * Parse operation-specific flags and positionals into an input payload object.
 *
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @param {readonly string[]} tokens
 * @param {{ inputJson?: string; presetInput?: Record<string, unknown>; stdinText?: string | null; stdinIds?: boolean }} [options]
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
    const parsedJson = parseJsonOrAtFile(options.inputJson, '--input-json', { stdinText: options.stdinText });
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
    let token = tokens[i];
    if (token === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }

    // Safe high-frequency short alias: `-l` -> `--limit` when operation declares `limit`.
    if (token === '-l' && flagLookup.has('limit')) {
      token = '--limit';
    } else if (token.startsWith('-l=') && flagLookup.has('limit')) {
      token = `--limit=${token.slice(3)}`;
    }

    if (!token.startsWith('--') || token === '--') {
      positionals.push(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    const rawName = (eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2)).trim();
    const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

    // Support `--no-<flag>` for boolean properties and `--clear-<flag>` for nullable properties.
    let negated = false;
    let clearNullable = false;
    let lookupKey = rawName;
    if (rawName.startsWith('no-') && !flagLookup.has(rawName) && !flagLookup.has(rawName.toLowerCase())) {
      const positive = rawName.slice(3);
      if (flagLookup.has(positive) || flagLookup.has(positive.toLowerCase())) {
        negated = true;
        lookupKey = positive;
      }
    } else if (rawName.startsWith('clear-') && !flagLookup.has(rawName) && !flagLookup.has(rawName.toLowerCase())) {
      const targetKey = rawName.slice(6);
      if (flagLookup.has(targetKey) || flagLookup.has(targetKey.toLowerCase())) {
        clearNullable = true;
        lookupKey = targetKey;
      }
    }

    const entry = flagLookup.get(lookupKey) || flagLookup.get(lookupKey.toLowerCase());
    if (!entry) {
      const availableFlags = Object.keys(properties)
        .filter((k) => !MCP_ONLY_PARAM_NAMES.includes(k))
        .map((k) => `--${toKebabCase(k)}`);
      const suggestions = suggestClosest(`--${rawName}`, availableFlags, { maxResults: 3, maxDistance: 3 });
      throw createOperationError(
        'INVALID_ARGS',
        `Unknown flag "--${rawName}" for command "pq ${op.cliMeta.path.join(' ')}"`,
        {
          flag: `--${rawName}`,
          command: op.cliMeta.path.join(' '),
          availableFlags,
          ...(suggestions.length > 0 ? { suggestions } : {}),
        },
      );
    }

    const { paramName, schema } = entry;
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const isPureBoolean = types.includes('boolean') && types.length === 1;

    if (clearNullable) {
      if (!types.includes('null')) {
        throw createOperationError(
          'INVALID_ARGS',
          `Flag "--${rawName}" cannot clear non-nullable parameter "${paramName}"`,
          { flag: `--${rawName}` },
        );
      }
      payload[paramName] = null;
      continue;
    }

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

    const coerced = coerceFlagValue(rawValue, schema, rawName, paramName, { stdinText: options.stdinText });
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
        payload[paramName] = coerceFlagValue(rawVal, propSchema, paramName, paramName, { stdinText: options.stdinText });
      }
    }
  }

  // Inject newline-delimited IDs from stdin when `--stdin-ids` is enabled.
  if (options.stdinIds && typeof options.stdinText === 'string') {
    const ids = stripUtf8Bom(options.stdinText)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const idArrayTarget = ['paperIds', 'noteIds', 'itemKeys', 'attachmentIds', 'paths'].find((key) =>
      Object.prototype.hasOwnProperty.call(properties, key),
    );
    if (!idArrayTarget) {
      throw createOperationError(
        'INVALID_ARGS',
        `Command "pq ${op.cliMeta.path.join(' ')}" does not accept a batch ID array for --stdin-ids`,
        { command: op.cliMeta.path.join(' ') },
      );
    }
    const existing = Array.isArray(payload[idArrayTarget]) ? payload[idArrayTarget] : [];
    payload[idArrayTarget] = [...existing, ...ids];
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
 *   stdout?: { write: (chunk: string) => unknown; isTTY?: boolean };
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
 *   entryPath?: string;
 *   inRepl?: boolean;
 *   env?: NodeJS.ProcessEnv;
 *   spawnDetachedAsyncJob?: (...args: any[]) => any;
 * }} [io]
 * @returns {Promise<{ exitCode: number; outputMode: 'human' | 'json' | 'jsonl' | 'help' | 'version' }>}
 */
async function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const stdin = io.stdin || process.stdin;
  const env = io.env || process.env;
  const version = io.version || readCliVersion();
  const catalog = io.catalog || buildUnifiedCatalog();

  /** @type {'human' | 'json' | 'jsonl' | 'help' | 'version'} */
  let outputMode = 'human';
  /** @type {'auto' | 'table' | 'compact' | 'json' | 'jsonl' | 'raw' | 'ids'} */
  let effectiveFormat = 'auto';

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
    if (Array.isArray(argv) && (argv.includes('--jsonl') || argv.includes('--format=jsonl')) && !argv.includes('--json')) {
      outputMode = 'jsonl';
      effectiveFormat = 'jsonl';
    } else if (Array.isArray(argv) && (argv.includes('--json') || argv.includes('--raw') || argv.includes('--format=json') || argv.includes('--format=raw')) && !argv.includes('--jsonl')) {
      outputMode = 'json';
      effectiveFormat = 'json';
    }
    const exitCode = emitErrorOutput(error);
    return { exitCode, outputMode };
  }

  const { globalOpts, rest } = parsed;
  const envDefaultFmt = String(env?.PQ_DEFAULT_FORMAT || '').trim().toLowerCase();
  if (globalOpts.jsonl) {
    outputMode = 'jsonl';
    effectiveFormat = 'jsonl';
  } else if (globalOpts.raw) {
    outputMode = 'json';
    effectiveFormat = 'raw';
  } else if (globalOpts.json) {
    outputMode = 'json';
    effectiveFormat = 'json';
  } else if (globalOpts.idsOnly || globalOpts.quiet) {
    outputMode = 'human';
    effectiveFormat = 'ids';
  } else if (globalOpts.format) {
    effectiveFormat = /** @type {'auto' | 'table' | 'compact' | 'json' | 'jsonl' | 'raw'} */ (globalOpts.format);
    outputMode = effectiveFormat === 'jsonl' ? 'jsonl' : (effectiveFormat === 'json' || effectiveFormat === 'raw' ? 'json' : 'human');
  } else if (VALID_CLI_FORMATS.has(envDefaultFmt)) {
    effectiveFormat = /** @type {'auto' | 'table' | 'compact' | 'json' | 'jsonl' | 'raw'} */ (envDefaultFmt);
    outputMode = effectiveFormat === 'jsonl' ? 'jsonl' : (effectiveFormat === 'json' || effectiveFormat === 'raw' ? 'json' : 'human');
  }

  /**
   * Format and emit a successful command payload respecting `--fields`,
   * `--ids-only`/`--quiet`, `--format`, `--raw`, `--json`, `--jsonl`, and payload size guard.
   *
   * @param {unknown} data
   * @param {{ operationId?: string; command?: string; customHuman?: (d: any) => string; jsonlAlreadyStarted?: boolean }} [meta]
   */
  function emitSuccessOutput(data, meta = {}) {
    const projected = globalOpts.fields.length > 0 ? projectFields(data, globalOpts.fields) : data;
    const sizeCheck = applyPayloadSizeGuard(projected, { maxBytes: globalOpts.maxOutputBytes });
    const warnings = sizeCheck.exceeded && sizeCheck.warning ? [sizeCheck.warning] : [];

    if (effectiveFormat === 'jsonl') {
      if (!meta.jsonlAlreadyStarted) {
        stdout.write(
          formatJsonlEvent('started', {
            ...(meta.operationId ? { operationId: meta.operationId } : {}),
            ...(meta.command ? { command: meta.command } : {}),
          }),
        );
      }
      stdout.write(
        formatJsonlEvent('result', {
          ok: true,
          ...(meta.operationId ? { operationId: meta.operationId } : {}),
          ...(meta.command ? { command: meta.command } : {}),
          data: projected,
          ...(warnings.length > 0 ? { warnings } : {}),
        }),
      );
      return;
    }

    if (effectiveFormat === 'raw') {
      if (warnings.length > 0) stderr.write(`Warning: ${warnings.join(' ')}\n`);
      stdout.write(formatRawJson(projected));
      return;
    }

    if (effectiveFormat === 'json') {
      stdout.write(
        formatJsonSuccess(projected, {
          operationId: meta.operationId,
          command: meta.command,
          ...(warnings.length > 0 ? { warnings } : {}),
        }),
      );
      return;
    }

    if (effectiveFormat === 'ids') {
      stdout.write(extractIds(projected));
      return;
    }

    if (warnings.length > 0) {
      stderr.write(`Warning: ${warnings.join(' ')}\n`);
    }

    if (effectiveFormat === 'table') {
      stdout.write(formatTableResult(projected, meta));
      return;
    }

    if (effectiveFormat === 'compact') {
      stdout.write(formatCompactResult(projected, meta));
      return;
    }

    // `auto` human mode: use custom human formatter when provided, table on TTY, compact otherwise.
    if (typeof meta.customHuman === 'function') {
      stdout.write(meta.customHuman(projected));
    } else if (stdout && stdout.isTTY) {
      stdout.write(formatTableResult(projected, meta));
    } else {
      stdout.write(formatCompactResult(projected, meta));
    }
  }

  // 1. `--version` or `pq version`
  if (globalOpts.version || (rest.length === 1 && rest[0] === 'version')) {
    if (outputMode === 'json' || outputMode === 'jsonl') {
      emitSuccessOutput({ version }, { command: 'version' });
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
      if (groupName === 'setup') {
        stdout.write(
          [
            'Usage: pq setup <path|shim> [options]',
            '',
            'Commands in "setup":',
            '  path                   Inspect or update HKCU user PATH registration (--status|--add|--remove [--dir <dir>])',
            '  shim                   Install or repair paired pq.cmd + POSIX pq bridge shims (--fix [--dir <dir>] [--force])',
            '',
          ].join('\n'),
        );
        return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
      }
      if (groupName === 'session') {
        stdout.write(
          [
            'Usage: pq session <status|use|clear|history> [options]',
            '',
            'Commands in "session":',
            '  status                 Show current session context pointers (@paper/@note/@cat/@matrix) and lastPreview',
            '  use <kind> <id>        Bind @paper, @note, @category, or @matrix pointer in the active session',
            '  clear [target]         Clear paper, note, category, matrix, preview, or all pointers',
            '  history [--limit N]    Show recent sanitized session command history (max 50)',
            '',
          ].join('\n'),
        );
        return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
      }
      if (groupName === 'repl') {
        stdout.write(
          [
            'Usage: pq repl [options]',
            '',
            'Start an interactive or piped stateful REPL reusing a warm PaperQuayKnowledgeService instance.',
            '',
            'Options:',
            '  --session <name>       Named session isolation (default: default)',
            '  --data-dir <dir>       Override PaperQuay data directory',
            '  --allow-parallel       Inherit --allow-parallel for write commands in this session',
            '  --format <mode>        Default output format (auto|table|compact|json|jsonl|raw)',
            '  --fail-fast            Stop piped non-TTY batch execution on first non-zero exit code',
            '',
          ].join('\n'),
        );
        return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
      }
      const groupOps = catalog.list().filter((op) => op.cliMeta.path[0] === groupName);
      if (groupOps.length === 0) {
        const allGroups = [...new Set([...catalog.list().map((op) => op.cliMeta.path[0]), 'setup', 'session', 'repl'])];
        const suggestions = suggestClosest(groupName, allGroups, { maxResults: 3, maxDistance: 3 });
        const exitCode = emitErrorOutput(
          createOperationError('UNKNOWN_GROUP', `Unknown command group: ${groupName}`, {
            group: groupName,
            ...(suggestions.length > 0 ? { suggestions } : {}),
          }),
        );
        return { exitCode, outputMode };
      }
      stdout.write(formatGroupHelp(catalog, groupName));
      return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
    }
    const route = resolveOperationRoute(catalog, positionalHelpTokens[0], positionalHelpTokens[1]);
    if (!route) {
      const candidates = listGroupActionNames(catalog, positionalHelpTokens[0]);
      const suggestions = suggestClosest(positionalHelpTokens[1], candidates, { maxResults: 3, maxDistance: 3 })
        .map((a) => `pq ${positionalHelpTokens[0]} ${a}`);
      const exitCode = emitErrorOutput(
        createOperationError(
          'UNKNOWN_COMMAND',
          `Unknown command: pq ${positionalHelpTokens[0]} ${positionalHelpTokens[1]}`,
          {
            group: positionalHelpTokens[0],
            action: positionalHelpTokens[1],
            ...(suggestions.length > 0 ? { suggestions } : {}),
          },
        ),
      );
      return { exitCode, outputMode };
    }
    stdout.write(
      formatOperationHelp(route.operation, {
        catalog,
        presetInput: route.presetInput,
        resolvedPath: route.resolvedPath,
      }),
    );
    return { exitCode: CLI_EXIT_CODES.OK, outputMode: 'help' };
  }

  // 2.5 Built-in `pq describe <group> <action>` / `pq schema <group> <action>` (100% static!)
  if (rest[0] === 'describe' || rest[0] === 'schema') {
    const targetTokens = rest.slice(1).filter((t) => !t.startsWith('-'));
    if (targetTokens.length < 2) {
      const exitCode = emitErrorOutput(
        createOperationError(
          'INVALID_ARGS',
          `Usage: pq ${rest[0]} <group> <action> [--json]`,
          { command: rest[0] },
        ),
        { command: rest[0] },
      );
      return { exitCode, outputMode };
    }
    const [targetGroup, targetAction] = targetTokens;
    const knownGroupSet = new Set(catalog.list().map((op) => op.cliMeta.path[0]));
    if (!knownGroupSet.has(targetGroup)) {
      const suggestions = suggestClosest(targetGroup, [...knownGroupSet], { maxResults: 3, maxDistance: 3 });
      const exitCode = emitErrorOutput(
        createOperationError('UNKNOWN_GROUP', `Unknown command group "${targetGroup}". Run "pq --help" to list groups.`, {
          group: targetGroup,
          ...(suggestions.length > 0 ? { suggestions } : {}),
        }),
        { command: rest[0] },
      );
      return { exitCode, outputMode };
    }
    const route = resolveOperationRoute(catalog, targetGroup, targetAction);
    if (!route) {
      const suggestions = suggestClosest(targetAction, listGroupActionNames(catalog, targetGroup), { maxResults: 3, maxDistance: 3 })
        .map((a) => `pq ${targetGroup} ${a}`);
      const exitCode = emitErrorOutput(
        createOperationError('UNKNOWN_COMMAND', `Unknown command "pq ${targetGroup} ${targetAction}".`, {
          group: targetGroup,
          action: targetAction,
          ...(suggestions.length > 0 ? { suggestions } : {}),
        }),
        { command: rest[0] },
      );
      return { exitCode, outputMode };
    }
    const description = describeOperation(route.operation, {
      catalog,
      presetInput: route.presetInput,
      resolvedPath: route.resolvedPath,
    });
    emitSuccessOutput(description, {
      command: 'describe',
      operationId: route.operation.operationId,
      customHuman: (d) => formatDescribeHuman(d),
    });
    return { exitCode: CLI_EXIT_CODES.OK, outputMode };
  }

  // 3. Built-in `pq list-commands` (pure Catalog projection, zero secret/config reads)
  if (rest[0] === 'list-commands') {
    try {
      let groupFilter = '';
      let readOnlyOnly = false;
      let writeOnly = false;
      let withSchema = false;
      let searchFilter = '';
      for (let i = 1; i < rest.length; i += 1) {
        const t = rest[i];
        if (t === '--group' && i + 1 < rest.length) {
          groupFilter = rest[i + 1];
          i += 1;
        } else if (t.startsWith('--group=')) {
          groupFilter = t.slice('--group='.length);
        } else if (t === '--search' && i + 1 < rest.length) {
          searchFilter = rest[i + 1].trim().toLowerCase();
          i += 1;
        } else if (t.startsWith('--search=')) {
          searchFilter = t.slice('--search='.length).trim().toLowerCase();
        } else if (t === '--with-schema') {
          withSchema = true;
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
        .map((op) => {
          const shorthands = getManageShorthandActions(op);
          const groupPrefix = op.cliMeta.path[0];
          const actionSuffix = op.cliMeta.path.slice(1).join(' ');
          const expandedShorthands = shorthands.map((sh) => {
            if (groupPrefix === 'graph' && actionSuffix === 'manage-relation') return `${groupPrefix} relation-${sh.shorthand}`;
            if (groupPrefix === 'graph' && actionSuffix === 'manage-author-alias') return `${groupPrefix} alias-${sh.shorthand}`;
            return sh.command || `${groupPrefix} ${sh.shorthand}`;
          });
          const baseEntry = {
            command: op.cliMeta.path.join(' '),
            operationId: op.operationId,
            mcpTool: op.mcpMeta.name,
            domain: op.domain,
            readOnly: op.readOnly,
            writeClass: op.writeClass,
            supportsJsonl: op.cliMeta.supportsJsonl,
            summary: op.cliMeta.summary,
            ...(expandedShorthands.length > 0 ? { shorthands: expandedShorthands } : {}),
            ...(withSchema ? { schema: describeOperation(op, { catalog }) } : {}),
          };
          return baseEntry;
        })
        .filter((entry) => {
          if (!searchFilter) return true;
          const haystack = `${entry.command} ${entry.operationId} ${entry.summary} ${(entry.shorthands || []).join(' ')}`.toLowerCase();
          return haystack.includes(searchFilter);
        })
        .sort((a, b) => (a.command < b.command ? -1 : a.command > b.command ? 1 : 0));

      const data = { count: entries.length, commands: entries };
      emitSuccessOutput(data, {
        command: 'list-commands',
        customHuman: () => formatHumanCommandList(entries, { catalog }),
      });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'list-commands' });
      return { exitCode, outputMode };
    }
  }

  // 3.5 Built-in `pq doctor env` (pure PATH/shim/bundle diagnostics; zero service startup!)
  if (rest[0] === 'doctor' && rest[1] === 'env') {
    try {
      const doctorEnvDiag = require('../shared/mcpClientDiagnostics.cjs');
      const repoRoot = path.resolve(__dirname, '..', '..');
      const envDiag = doctorEnvDiag.inspectCliEnvironment({
        repoRoot,
        appPath: repoRoot,
        dataDir: globalOpts.dataDir || undefined,
        expectedVersion: version,
        env,
      });
      emitSuccessOutput(envDiag, { command: 'doctor env' });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'doctor env' });
      return { exitCode, outputMode };
    }
  }

  // 3.6 Built-in `pq setup <path|shim>` (HKCU PATH & paired shim management)
  if (rest[0] === 'setup') {
    try {
      const subAction = rest[1] || '';
      const setupTokens = rest.slice(2);
      const {
        addInstallDirToUserPath,
        fixCliEnvironment,
        getUserPathStatus,
        installPairedShims,
        removeInstallDirFromUserPath,
      } = require('./setupShim.cjs');

      let targetDir = '';
      let flagAdd = false;
      let flagRemove = false;
      let flagStatus = false;
      let flagFix = false;
      let flagForce = false;

      for (let i = 0; i < setupTokens.length; i += 1) {
        const t = setupTokens[i];
        if (t === '--dir' && i + 1 < setupTokens.length) {
          targetDir = setupTokens[i + 1];
          i += 1;
        } else if (t.startsWith('--dir=')) {
          targetDir = t.slice('--dir='.length);
        } else if (t === '--add') {
          flagAdd = true;
        } else if (t === '--remove') {
          flagRemove = true;
        } else if (t === '--status') {
          flagStatus = true;
        } else if (t === '--fix') {
          flagFix = true;
        } else if (t === '--force') {
          flagForce = true;
        } else {
          throw createOperationError('INVALID_ARGS', `Unknown flag for pq setup ${subAction}: ${t}`, { flag: t });
        }
      }

      const repoRoot = path.resolve(__dirname, '..', '..');
      if (subAction === 'path') {
        if (flagAdd && flagRemove) {
          throw createOperationError('INVALID_ARGS', '--add and --remove are mutually exclusive');
        }
        let result;
        if (flagAdd) {
          if (!targetDir) {
            throw createOperationError('INVALID_ARGS', 'pq setup path --add requires --dir <installDir>');
          }
          result = addInstallDirToUserPath({ installDir: path.resolve(targetDir) });
        } else if (flagRemove) {
          if (!targetDir) {
            throw createOperationError('INVALID_ARGS', 'pq setup path --remove requires --dir <installDir>');
          }
          result = removeInstallDirFromUserPath({ installDir: path.resolve(targetDir) });
        } else {
          result = getUserPathStatus({
            ...(targetDir ? { installDir: path.resolve(targetDir) } : {}),
            env,
          });
        }
        void flagStatus;
        emitSuccessOutput(result, { command: 'setup path' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }

      if (subAction === 'shim') {
        let result;
        if (flagFix || !targetDir) {
          result = fixCliEnvironment({
            repoRoot,
            appPath: repoRoot,
            dataDir: globalOpts.dataDir || undefined,
            expectedVersion: version,
            env,
            ...(targetDir ? { targetDir: path.resolve(targetDir) } : {}),
            force: flagForce,
          });
        } else {
          const cliEntry = path.join(repoRoot, 'bin', 'paperquay-cli.cjs');
          result = installPairedShims({
            targetDir: path.resolve(targetDir),
            cliEntry,
            force: flagForce,
          });
        }
        emitSuccessOutput(result, { command: 'setup shim' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }

      throw createOperationError('INVALID_ARGS', 'Usage: pq setup <path|shim> [--status|--add|--remove|--fix] [--dir <dir>] [--force]');
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: `setup ${rest[1] || ''}`.trim() });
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

  /**
   * Resolve dataDir for session persistence without needlessly booting SQLite.
   * @param {any} [svc]
   * @returns {string}
   */
  function resolveSessionDataDir(svc = null) {
    if (globalOpts.dataDir) return path.resolve(globalOpts.dataDir);
    if (svc && svc.appPaths && typeof svc.appPaths.dataDir === 'string' && svc.appPaths.dataDir) {
      return path.resolve(svc.appPaths.dataDir);
    }
    if (env && typeof env.PAPERQUAY_DATA_DIR === 'string' && env.PAPERQUAY_DATA_DIR.trim()) {
      return path.resolve(env.PAPERQUAY_DATA_DIR.trim());
    }
    return '';
  }

  const activeSessionName = globalOpts.session || String(env?.PQ_SESSION || '').trim() || 'default';

  // 3.65 Built-in `pq session <status|use|clear|history>` (atomic `.cli-sessions/<name>.json`)
  if (rest[0] === 'session') {
    try {
      const sessionMod = require('./sessionStore.cjs');
      const subAction = rest[1] || 'status';
      let dataDir = resolveSessionDataDir(io.service);
      if (!dataDir) {
        const svc = acquireService();
        dataDir = resolveSessionDataDir(svc);
      }

      if (subAction === 'status') {
        const sessionState = sessionMod.loadCliSession(dataDir, activeSessionName);
        emitSuccessOutput(sessionState, { command: 'session status' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }
      if (subAction === 'use') {
        const kind = rest[2] || '';
        const id = rest[3] || '';
        const label = rest[4] || null;
        if (!kind || !id) {
          throw createOperationError('INVALID_ARGS', 'Usage: pq session use <paper|note|category|matrix> <id> [label]');
        }
        const updated = sessionMod.setSessionPointer(dataDir, activeSessionName, /** @type {any} */ (kind), id, label);
        emitSuccessOutput(updated, { command: 'session use' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }
      if (subAction === 'clear') {
        const target = rest[2] || 'all';
        const updated = sessionMod.clearSessionPointers(dataDir, activeSessionName, /** @type {any} */ (target));
        emitSuccessOutput(updated, { command: 'session clear' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }
      if (subAction === 'history') {
        let limit = 20;
        const histTokens = rest.slice(2);
        for (let i = 0; i < histTokens.length; i += 1) {
          const t = histTokens[i];
          if ((t === '--limit' || t === '-l') && i + 1 < histTokens.length) {
            limit = parseNumberValue(histTokens[i + 1], true, 'limit');
            i += 1;
          } else if (t.startsWith('--limit=')) {
            limit = parseNumberValue(t.slice('--limit='.length), true, 'limit');
          } else {
            throw createOperationError('INVALID_ARGS', `Unknown flag for pq session history: ${t}`, { flag: t });
          }
        }
        const sessionState = sessionMod.loadCliSession(dataDir, activeSessionName);
        const items = Array.isArray(sessionState.history) ? sessionState.history.slice(-Math.max(1, limit)) : [];
        emitSuccessOutput({ sessionName: sessionState.sessionName, count: items.length, history: items }, { command: 'session history' });
        return { exitCode: CLI_EXIT_CODES.OK, outputMode };
      }

      throw createOperationError('INVALID_ARGS', 'Usage: pq session <status|use|clear|history>');
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: `session ${rest[1] || ''}`.trim() });
      return { exitCode, outputMode };
    } finally {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
    }
  }

  // 3.66 Built-in `pq repl` (warm-process interactive & piped batch REPL)
  if (rest[0] === 'repl') {
    try {
      const replMod = require('./repl.cjs');
      const replOutcome = await replMod.runRepl({
        catalog,
        service: io.service,
        serviceFactory: io.serviceFactory,
        dataDir: globalOpts.dataDir,
        sessionName: activeSessionName,
        allowParallel: globalOpts.allowParallel,
        format: effectiveFormat === 'ids' ? 'compact' : effectiveFormat,
        failFast: globalOpts.failFast,
        version,
        entryPath: io.entryPath,
        stdin,
        stdout,
        stderr,
        env,
        runCli,
      });
      return { exitCode: replOutcome.exitCode, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'repl' });
      return { exitCode, outputMode };
    }
  }

  // 3.7 Built-in `pq job logs <jobId> [--tail N]` (D-CLI-1 persisted async job logs)
  if (rest[0] === 'job' && rest[1] === 'logs') {
    try {
      const logTokens = rest.slice(2);
      let jobId = '';
      let tail = 50;
      for (let i = 0; i < logTokens.length; i += 1) {
        const t = logTokens[i];
        if ((t === '--tail' || t === '-n') && i + 1 < logTokens.length) {
          tail = parseNumberValue(logTokens[i + 1], true, 'tail');
          i += 1;
        } else if (t.startsWith('--tail=')) {
          tail = parseNumberValue(t.slice('--tail='.length), true, 'tail');
        } else if (t === '--job-id' && i + 1 < logTokens.length) {
          jobId = logTokens[i + 1];
          i += 1;
        } else if (t.startsWith('--job-id=')) {
          jobId = t.slice('--job-id='.length);
        } else if (!t.startsWith('-') && !jobId) {
          jobId = t;
        } else {
          throw createOperationError('INVALID_ARGS', `Unknown argument for pq job logs: ${t}`, { flag: t });
        }
      }
      if (!jobId) {
        throw createOperationError('INVALID_ARGS', 'Usage: pq job logs <jobId> [--tail 50]');
      }
      const svc = acquireService();
      const resolvedDataDir = globalOpts.dataDir || svc?.appPaths?.dataDir || '';
      const { readCliAsyncJobLogs } = require('../mcp/domains/indexJobs.cjs');
      const logs = readCliAsyncJobLogs(resolvedDataDir, jobId, { tail });
      emitSuccessOutput(logs, { command: 'job logs' });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'job logs' });
      return { exitCode, outputMode };
    } finally {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
    }
  }

  // 3.8 Built-in `pq doctor` (no subcommand -> aggregate runtime + env)
  if (rest[0] === 'doctor' && rest.length === 1) {
    try {
      const svc = acquireService();
      const runtimeOp = catalog.getByCliPath(['doctor', 'runtime']);
      const runtime = runtimeOp ? await catalog.execute(runtimeOp.operationId, { service: svc, transport: 'cli' }, {}) : null;
      const doctorFullDiag = require('../shared/mcpClientDiagnostics.cjs');
      const repoRoot = path.resolve(__dirname, '..', '..');
      const cliEnv = doctorFullDiag.inspectCliEnvironment({
        repoRoot,
        appPath: repoRoot,
        dataDir: globalOpts.dataDir || svc?.appPaths?.dataDir || undefined,
        expectedVersion: version,
        env,
      });
      emitSuccessOutput({ runtime, env: cliEnv }, { command: 'doctor' });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'doctor' });
      return { exitCode, outputMode };
    } finally {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
    }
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

      emitSuccessOutput(capabilities, {
        command: 'capabilities',
        customHuman: (d) => formatHumanCapabilities(d),
      });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      const exitCode = emitErrorOutput(error, { command: 'capabilities' });
      return { exitCode, outputMode };
    } finally {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
    }
  }

  // 5. Resolve `<group> <action>` operation from Catalog
  const group = rest[0];
  const action = rest[1];
  const knownGroups = new Set(catalog.list().map((op) => op.cliMeta.path[0]));
  if (!knownGroups.has(group)) {
    const suggestions = suggestClosest(
      group,
      [...knownGroups, 'describe', 'list-commands', 'capabilities', 'setup'],
      { maxResults: 3, maxDistance: 3 },
    );
    const exitCode = emitErrorOutput(
      createOperationError('UNKNOWN_GROUP', `Unknown command group "${group}". Run "pq --help" to list groups.`, {
        group,
        ...(suggestions.length > 0 ? { suggestions } : {}),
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
    const candidates = listGroupActionNames(catalog, group);
    const suggestions = suggestClosest(action, candidates, { maxResults: 3, maxDistance: 3 })
      .map((a) => `pq ${group} ${a}`);
    const exitCode = emitErrorOutput(
      createOperationError(
        'UNKNOWN_COMMAND',
        `Unknown command "pq ${group} ${action}". Run "pq ${group} --help" to list actions.`,
        {
          group,
          action,
          ...(suggestions.length > 0 ? { suggestions } : {}),
        },
      ),
    );
    return { exitCode, outputMode };
  }

  const op = route.operation;
  const commandLabel = op.cliMeta.path.join(' ');
  const rawOpTokens = rest.slice(2);

  // Extract CLI-only figure transport options (`--out <path>`, `--include-base64`)
  // before schema validation so `read_paper_figure` never rejects them as unknown args.
  const figureCliOpts = {
    outPath: '',
    includeBase64: false,
  };
  /** @type {string[]} */
  let opTokens = rawOpTokens;
  if (isMineruFigureOperation(op)) {
    opTokens = [];
    for (let i = 0; i < rawOpTokens.length; i += 1) {
      const tok = rawOpTokens[i];
      if (tok === '--') {
        opTokens.push(...rawOpTokens.slice(i));
        break;
      }
      if (tok === '--include-base64') {
        figureCliOpts.includeBase64 = true;
        continue;
      }
      if (tok.startsWith('--include-base64=')) {
        try {
          figureCliOpts.includeBase64 = parseBooleanValue(tok.slice('--include-base64='.length), 'include-base64');
        } catch (error) {
          const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
          return { exitCode, outputMode };
        }
        continue;
      }
      if (tok === '--out' || tok === '-o') {
        if (i + 1 >= rawOpTokens.length) {
          const exitCode = emitErrorOutput(
            createOperationError('INVALID_ARGS', `${tok} requires an output file path`, { flag: tok }),
            { operationId: op.operationId, command: commandLabel },
          );
          return { exitCode, outputMode };
        }
        figureCliOpts.outPath = rawOpTokens[i + 1];
        i += 1;
        continue;
      }
      if (tok.startsWith('--out=')) {
        figureCliOpts.outPath = tok.slice('--out='.length);
        continue;
      }
      opTokens.push(tok);
    }
  }

  /** @type {string | null} */
  let stdinText = null;
  if (needsStdinForArgs(opTokens, globalOpts)) {
    if (globalOpts.passwordStdin) {
      const exitCode = emitErrorOutput(
        createOperationError(
          'INVALID_ARGS',
          'Cannot read both --password-stdin and stdin JSON/IDs (-) in the same invocation.',
          { command: commandLabel },
        ),
        { operationId: op.operationId, command: commandLabel },
      );
      return { exitCode, outputMode };
    }
    try {
      stdinText = await readStreamUtf8(stdin);
    } catch (error) {
      const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
      return { exitCode, outputMode };
    }
  }

  // Expand `@paper`/`@note`/`@cat`/`@category`/`@matrix` aliases from session store if referenced.
  const hasSessionAliasToken = opTokens.some((tok) =>
    /^@(?:paper|note|cat|category|matrix)$/i.test(tok) ||
    /= @(?:paper|note|cat|category|matrix)$/i.test(tok) ||
    /=@(?:paper|note|cat|category|matrix)$/i.test(tok),
  );
  if (hasSessionAliasToken) {
    try {
      const sessionAliasMod = require('./sessionStore.cjs');
      let aliasDataDir = resolveSessionDataDir(io.service);
      if (!aliasDataDir) {
        const svc = acquireService();
        aliasDataDir = resolveSessionDataDir(svc);
      }
      const loadedSession = sessionAliasMod.loadCliSession(aliasDataDir, activeSessionName);
      opTokens = sessionAliasMod.expandSessionAliasesInTokens(opTokens, loadedSession);
    } catch (error) {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
      const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
      return { exitCode, outputMode };
    }
  }

  /** @type {Record<string, any>} */
  let previewPreset = { ...route.presetInput };
  if (globalOpts.fromPreview) {
    try {
      const previewSessionMod = require('./sessionStore.cjs');
      let previewDataDir = resolveSessionDataDir(io.service);
      if (!previewDataDir) {
        const svc = acquireService();
        previewDataDir = resolveSessionDataDir(svc);
      }
      const resolvedPreview = previewSessionMod.resolveSessionPreview(
        previewDataDir,
        activeSessionName,
        globalOpts.fromPreview,
      );
      const opProps = isPlainObject(op.inputSchema?.properties) ? op.inputSchema.properties : {};
      const mergedFromPreview = /** @type {Record<string, any>} */ ({});
      if (isPlainObject(resolvedPreview.params)) {
        for (const [k, v] of Object.entries(resolvedPreview.params)) {
          if (Object.prototype.hasOwnProperty.call(opProps, k) && v !== undefined) {
            mergedFromPreview[k] = v;
          }
        }
      }
      if (resolvedPreview.paperId && Object.prototype.hasOwnProperty.call(opProps, 'paperId')) {
        mergedFromPreview.paperId = resolvedPreview.paperId;
      }
      if (Array.isArray(resolvedPreview.paperIds) && Object.prototype.hasOwnProperty.call(opProps, 'paperIds')) {
        mergedFromPreview.paperIds = resolvedPreview.paperIds;
      }
      if (resolvedPreview.previewVersion && Object.prototype.hasOwnProperty.call(opProps, 'previewVersion')) {
        mergedFromPreview.previewVersion = resolvedPreview.previewVersion;
      }
      if (resolvedPreview.planHash && Object.prototype.hasOwnProperty.call(opProps, 'planHash')) {
        mergedFromPreview.planHash = resolvedPreview.planHash;
      }
      if (resolvedPreview.expectedUpdatedAt !== undefined && resolvedPreview.expectedUpdatedAt !== null && Object.prototype.hasOwnProperty.call(opProps, 'expectedUpdatedAt')) {
        mergedFromPreview.expectedUpdatedAt = resolvedPreview.expectedUpdatedAt;
      }
      if (Object.prototype.hasOwnProperty.call(opProps, 'requestId') && !mergedFromPreview.requestId) {
        mergedFromPreview.requestId = `cli-${crypto.randomUUID()}`;
      }
      previewPreset = { ...mergedFromPreview, ...route.presetInput };
    } catch (error) {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
      const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
      return { exitCode, outputMode };
    }
  }

  /** @type {Record<string, any>} */
  let inputPayload;
  try {
    inputPayload = parseOperationArgs(op, opTokens, {
      inputJson: globalOpts.inputJson,
      presetInput: previewPreset,
      stdinText,
      stdinIds: globalOpts.stdinIds,
    });
    // Normalize ergonomic CLI action aliases on `attachment preview` (e.g. attach-translated -> attach-translation).
    if (op.operationId === 'attachment.preview' && typeof inputPayload.action === 'string') {
      const pdfAttMod = require('../mcp/domains/pdfAttachments.cjs');
      inputPayload.action = pdfAttMod.normalizeAttachmentPreviewAction(inputPayload.action);
    }
  } catch (error) {
    if (ownedService && typeof ownedService.close === 'function') {
      try {
        ownedService.close();
      } catch {}
      ownedService = null;
    }
    const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
    return { exitCode, outputMode };
  }

  // 6. Backup export pre-checks & password handling (`--password-stdin` or hidden TTY prompt; NEVER argv)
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
      // Validate writability and destination syntax BEFORE consuming stdin or prompting TTY.
      if (typeof inputPayload.destinationPath === 'string' && inputPayload.destinationPath.trim()) {
        const dest = inputPayload.destinationPath.trim();
        if (!path.isAbsolute(dest)) {
          throw createOperationError('INVALID_DESTINATION', 'destinationPath must be an absolute path inside the allowed export directory.');
        }
        if (path.extname(dest).toLowerCase() !== '.pqbackup') {
          throw createOperationError('INVALID_DESTINATION', 'Backup output file must end with .pqbackup.');
        }
      }
      const precheckService = acquireService();
      if (precheckService && typeof precheckService.assertWritable === 'function') {
        precheckService.assertWritable(globalOpts.allowParallel, { writeClass: 'C' });
      }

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
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
      const exitCode = emitErrorOutput(error, { operationId: op.operationId, command: commandLabel });
      return { exitCode, outputMode };
    }
  }

  // 6.5 Detached CLI async job dispatch (D-CLI-1) for one-shot `--async` invocations
  const { isDetachedAsyncOperation, spawnDetachedCliAsyncJob } = require('./asyncWorker.cjs');
  if (inputPayload.async === true && isDetachedAsyncOperation(op.operationId) && !io.inRepl && (!io.service || typeof io.spawnDetachedAsyncJob === 'function')) {
    try {
      const validatedArgs = op.validator ? op.validator(inputPayload, { transport: 'cli' }) : inputPayload;
      const precheckService = acquireService();
      if (precheckService && typeof precheckService.assertWritable === 'function') {
        precheckService.assertWritable(globalOpts.allowParallel, { writeClass: op.writeClass });
      }
      const resolvedDataDir = globalOpts.dataDir || precheckService?.appPaths?.dataDir || '';
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
      const spawner = typeof io.spawnDetachedAsyncJob === 'function' ? io.spawnDetachedAsyncJob : spawnDetachedCliAsyncJob;
      const spawned = spawner({
        dataDir: resolvedDataDir,
        operationId: op.operationId,
        args: /** @type {Record<string, any>} */ (validatedArgs),
        allowParallel: globalOpts.allowParallel,
        entryPath: io.entryPath || path.resolve(__dirname, '..', '..', 'bin', 'paperquay-cli.cjs'),
        env,
      });
      emitSuccessOutput(spawned, { operationId: op.operationId, command: commandLabel });
      return { exitCode: CLI_EXIT_CODES.OK, outputMode };
    } catch (error) {
      if (ownedService && typeof ownedService.close === 'function') {
        try {
          ownedService.close();
        } catch {}
        ownedService = null;
      }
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
        const rawPayload = event && typeof event === 'object' && 'payload' in event
          ? event.payload
          : event;
        const innerType = event && typeof event === 'object' && typeof event.type === 'string'
          ? event.type
          : 'progress';
        const baseObj = isPlainObject(rawPayload) ? { ...rawPayload } : { value: rawPayload };
        if (innerType === 'error') {
          stdout.write(
            formatJsonlEvent('progress', {
              stage: 'item_error',
              itemStatus: 'failed',
              ...baseObj,
            }),
          );
          return;
        }
        if (innerType === 'started' || innerType === 'result') {
          stdout.write(
            formatJsonlEvent('progress', {
              stage: innerType,
              ...baseObj,
            }),
          );
          return;
        }
        stdout.write(formatJsonlEvent('progress', baseObj));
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

    let finalResult = result;
    if (isMineruFigureOperation(op) && isPlainObject(result)) {
      const projected = { ...result };
      const rawBase64 = typeof projected.base64 === 'string' ? projected.base64 : '';
      const sourceAssetPath = typeof projected.assetPath === 'string' ? projected.assetPath : '';

      if (figureCliOpts.outPath) {
        const trimmedOut = figureCliOpts.outPath.trim();
        if (!trimmedOut) {
          throw createOperationError('INVALID_ARGS', '--out requires a non-empty destination file path', { flag: '--out' });
        }
        const resolvedOut = path.resolve(trimmedOut);
        if (sourceAssetPath && fs.existsSync(sourceAssetPath)) {
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.copyFileSync(sourceAssetPath, resolvedOut);
          projected.exportedPath = resolvedOut;
        } else if (rawBase64) {
          fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
          fs.writeFileSync(resolvedOut, Buffer.from(rawBase64, 'base64'));
          projected.exportedPath = resolvedOut;
        } else {
          throw createOperationError(
            'FIGURE_IMAGE_UNAVAILABLE',
            'Cannot export figure image with --out because no image binary is available for this block.',
            { blockId: projected.blockId || null, paperId: projected.paperId || null },
          );
        }
      }

      if (rawBase64 && !figureCliOpts.includeBase64) {
        delete projected.base64;
        projected.base64Omitted = true;
      }
      finalResult = projected;
    }

    // Best-effort persist preview token to session store for `--from-preview last` continuation.
    const postSessionDataDir = resolveSessionDataDir(activeService);
    if (postSessionDataDir && isPlainObject(finalResult)) {
      const isPreviewOp =
        op.operationId === 'attachment.preview' ||
        op.operationId === 'paper.preview_delete' ||
        op.operationId === 'attachment.preview_normalize';
      if (isPreviewOp && (finalResult.previewVersion || finalResult.planHash)) {
        try {
          const postSessionMod = require('./sessionStore.cjs');
          const kind = op.operationId === 'attachment.preview'
            ? 'attachment'
            : (op.operationId === 'paper.preview_delete' ? 'delete' : 'normalize');
          postSessionMod.recordSessionPreview(postSessionDataDir, activeSessionName, {
            kind,
            command: commandLabel,
            ...(typeof inputPayload.paperId === 'string' ? { paperId: inputPayload.paperId } : {}),
            ...(Array.isArray(inputPayload.paperIds) ? { paperIds: inputPayload.paperIds } : {}),
            ...(typeof inputPayload.action === 'string' ? { action: inputPayload.action } : {}),
            ...(typeof finalResult.previewVersion === 'string' ? { previewVersion: finalResult.previewVersion } : {}),
            ...(typeof finalResult.planHash === 'string' ? { planHash: finalResult.planHash } : {}),
            ...(finalResult.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: finalResult.expectedUpdatedAt } : {}),
            params: inputPayload,
          });
        } catch {
          // Best-effort session preview recording must never fail the command.
        }
      }
    }

    await cancellation.finalize({
      service: ownedService,
      emitTerminal: () => {
        if (terminalEmitted) return;
        terminalEmitted = true;
        emitSuccessOutput(finalResult, {
          operationId: op.operationId,
          command: commandLabel,
          jsonlAlreadyStarted: true,
        });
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
