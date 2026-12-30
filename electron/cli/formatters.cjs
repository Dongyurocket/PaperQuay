'use strict';

/**
 * CLI Output Formatters & Sanitized Error Projection.
 *
 * Implements the 4 explicit `pq` CLI output modes (D7 contract §3.2):
 * 1. Human-readable terminal output (default)
 * 2. `--json`: single valid UTF-8 (strictly no BOM) JSON envelope to stdout
 * 3. `--jsonl`: streaming `started / progress / result / error` NDJSON events to stdout
 *    (diagnostics strictly to stderr)
 * 4. `--help`: statically generated purely from Catalog `cliMeta` + `inputSchema`
 *    (NEVER reads config files, env settings, or secret statuses)
 */

const {
  CLI_EXIT_CODES,
  createProgressEvent,
  resolveCliExitCode,
} = require('../core/operationCatalog.cjs');
const {
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
} = require('../shared/mcpSecretGuard.cjs');

/**
 * @typedef {{
 *   code: string;
 *   message: string;
 *   exitCode: number;
 *   details?: Record<string, unknown>;
 * }} SanitizedCliError
 */

/**
 * Strip any leading UTF-8 BOM (`\uFEFF`) so stdout JSON/JSONL is strictly BOM-free.
 * @param {string} text
 * @returns {string}
 */
function stripUtf8Bom(text) {
  const str = String(text ?? '');
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

/**
 * Resolve canonical CLI exit code including MCP-specific codes such as
 * `MCP_WRITE_DISABLED` and `INVALID_ARGUMENTS`.
 * @param {unknown} error
 * @returns {number}
 */
function resolveExtendedCliExitCode(error) {
  const rawCode = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' && typeof /** @type {Record<string, unknown>} */ (error).code === 'string'
      ? String(/** @type {Record<string, unknown>} */ (error).code)
      : '');
  const code = rawCode.trim().toUpperCase();

  if (code === 'MCP_WRITE_DISABLED') {
    return CLI_EXIT_CODES.CONFLICT_OR_LOCK;
  }
  if (
    code === 'INVALID_ARGUMENTS' ||
    code === 'UNKNOWN_COMMAND' ||
    code === 'UNKNOWN_GROUP' ||
    code === 'UNKNOWN_TOOL'
  ) {
    return CLI_EXIT_CODES.INVALID_ARGS;
  }
  if (
    code === 'MINERU_TOKEN_MISSING' ||
    code === 'EMBEDDING_AUTH_FAILED' ||
    code === 'CREDENTIAL_MISSING'
  ) {
    return CLI_EXIT_CODES.AUTH_OR_SECRET;
  }

  return resolveCliExitCode(error);
}

/**
 * Sanitize an error for external CLI output using `mcpSecretGuard.sanitizeErrorForExternal`
 * and attach its canonical `CLI_EXIT_CODES` exit code.
 *
 * @param {unknown} error
 * @returns {SanitizedCliError}
 */
function sanitizeCliError(error) {
  const base = sanitizeErrorForExternal(error);
  const exitCode = resolveExtendedCliExitCode(error);
  const resolvedExitCode = exitCode === CLI_EXIT_CODES.ERROR && base.code
    ? resolveExtendedCliExitCode(base.code)
    : exitCode;

  return {
    code: base.code,
    message: base.message,
    exitCode: resolvedExitCode,
    ...(base.details !== undefined ? { details: base.details } : {}),
  };
}

/**
 * Format a single valid UTF-8 (no BOM) JSON envelope for `--json` mode.
 * @param {unknown} payload
 * @returns {string}
 */
function serializeJsonLine(payload) {
  return `${stripUtf8Bom(JSON.stringify(payload))}\n`;
}

/**
 * Format a `--json` success envelope.
 * @param {unknown} data
 * @param {{ operationId?: string; command?: string }} [meta]
 * @returns {string}
 */
function formatJsonSuccess(data, meta = {}) {
  const sanitizedData = stripSensitiveMineruFields(data);
  return serializeJsonLine({
    ok: true,
    ...(meta.operationId ? { operationId: meta.operationId } : {}),
    ...(meta.command ? { command: meta.command } : {}),
    data: sanitizedData,
  });
}

/**
 * Format a `--json` error envelope.
 * @param {unknown} error
 * @param {{ operationId?: string; command?: string }} [meta]
 * @returns {string}
 */
function formatJsonError(error, meta = {}) {
  const sanitized = sanitizeCliError(error);
  return serializeJsonLine({
    ok: false,
    ...(meta.operationId ? { operationId: meta.operationId } : {}),
    ...(meta.command ? { command: meta.command } : {}),
    error: sanitized,
  });
}

/**
 * Format a single `--jsonl` event line (`started | progress | result | error`).
 * Guarantees UTF-8 without BOM and secret sanitization.
 *
 * @param {'started' | 'progress' | 'result' | 'error'} type
 * @param {unknown} payload
 * @returns {string}
 */
function formatJsonlEvent(type, payload = {}) {
  /** @type {Record<string, unknown>} */
  let sanitizedPayload;
  if (type === 'error') {
    const err = sanitizeCliError(payload);
    sanitizedPayload = {
      ok: false,
      code: err.code,
      message: err.message,
      exitCode: err.exitCode,
      ...(err.details !== undefined ? { details: err.details } : {}),
    };
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    sanitizedPayload = /** @type {Record<string, unknown>} */ (stripSensitiveMineruFields(payload));
  } else if (payload === undefined || payload === null) {
    sanitizedPayload = {};
  } else {
    sanitizedPayload = { value: stripSensitiveMineruFields(payload) };
  }

  const event = createProgressEvent(type, sanitizedPayload);
  return serializeJsonLine(event);
}

/**
 * Format a human-readable result for terminal display.
 * @param {unknown} data
 * @param {{ operationId?: string; command?: string }} [meta]
 * @returns {string}
 */
function formatHumanResult(data, meta = {}) {
  const sanitized = stripSensitiveMineruFields(data);
  if (typeof sanitized === 'string') {
    return sanitized.endsWith('\n') ? sanitized : `${sanitized}\n`;
  }
  if (sanitized === undefined || sanitized === null) {
    return meta.command ? `${meta.command}: ok\n` : 'ok\n';
  }
  return `${JSON.stringify(sanitized, null, 2)}\n`;
}

/**
 * Format a human-readable error message (written to stderr).
 * @param {unknown} error
 * @returns {string}
 */
function formatHumanError(error) {
  const sanitized = sanitizeCliError(error);
  const lines = [`Error [${sanitized.code}] (exit ${sanitized.exitCode}): ${sanitized.message}`];
  if (sanitized.details && Object.keys(sanitized.details).length > 0) {
    lines.push(`Details: ${JSON.stringify(sanitized.details)}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Group catalog operations by first CLI path segment (sorted deterministically).
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @returns {Map<string, import('../core/operationCatalog.cjs').NormalizedOperationDefinition[]>}
 */
function groupOperationsByCliGroup(catalog) {
  /** @type {Map<string, import('../core/operationCatalog.cjs').NormalizedOperationDefinition[]>} */
  const groups = new Map();
  for (const op of catalog.list()) {
    const group = op.cliMeta.path[0] || 'general';
    const list = groups.get(group) || [];
    list.push(op);
    groups.set(group, list);
  }
  /** @type {Map<string, import('../core/operationCatalog.cjs').NormalizedOperationDefinition[]>} */
  const sorted = new Map();
  for (const group of [...groups.keys()].sort()) {
    const items = (groups.get(group) || []).slice().sort((a, b) => {
      const ak = a.cliMeta.path.join(' ');
      const bk = b.cliMeta.path.join(' ');
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    });
    sorted.set(group, items);
  }
  return sorted;
}

/**
 * Generate static root `--help` purely from Catalog metadata (ZERO dynamic settings or secret reads).
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {{ version?: string }} [options]
 * @returns {string}
 */
function formatRootHelp(catalog, options = {}) {
  const version = options.version ? ` v${options.version}` : '';
  const groups = groupOperationsByCliGroup(catalog);
  const lines = [
    `PaperQuay CLI (pq)${version}`,
    '',
    'Usage:',
    '  pq <group> <action> [positionals...] [flags...]',
    '  pq <group> --help',
    '  pq <group> <action> --help',
    '  pq capabilities [--profile full|core] [--json]',
    '  pq list-commands [--group <group>] [--read-only | --write-only] [--json]',
    '',
    'Global Options:',
    '  --data-dir <dir>         Override PaperQuay data directory',
    '  --input-json <json|@f>   Pass operation parameters as JSON object or @file',
    '  --allow-parallel         Allow parallel writes while PaperQuay desktop is running',
    '  --password-stdin         Read backup password from stdin (backup export only)',
    '  --json                   Output a single UTF-8 (no BOM) JSON envelope to stdout',
    '  --jsonl                  Stream started/progress/result/error NDJSON events to stdout',
    '  -h, --help               Show static help generated from the Operation Catalog',
    '  -v, --version            Show CLI version',
    '',
    'Command Groups:',
  ];

  for (const [group, ops] of groups.entries()) {
    const readCount = ops.filter((op) => op.readOnly).length;
    const writeCount = ops.length - readCount;
    lines.push(`  ${group.padEnd(14)} ${ops.length} command(s) (${readCount} RO, ${writeCount} W)`);
  }

  lines.push('');
  lines.push('Exit Codes: 0=OK, 1=ERROR, 2=INVALID_ARGS, 3=CONFLICT_OR_LOCK, 4=AUTH_OR_SECRET, 130=INTERRUPTED');
  return `${lines.join('\n')}\n`;
}

/**
 * Generate static group `--help` purely from Catalog metadata (ZERO dynamic settings or secret reads).
 * @param {import('../core/operationCatalog.cjs').OperationCatalog} catalog
 * @param {string} groupName
 * @returns {string}
 */
function formatGroupHelp(catalog, groupName) {
  const groups = groupOperationsByCliGroup(catalog);
  const ops = groups.get(groupName) || [];
  const lines = [
    `Usage: pq ${groupName} <action> [options]`,
    '',
    `Commands in "${groupName}":`,
  ];
  for (const op of ops) {
    const action = op.cliMeta.path.slice(1).join(' ');
    const modeTag = op.readOnly ? '[RO]' : `[W:${op.writeClass}]`;
    const streamTag = op.cliMeta.supportsJsonl ? ' [jsonl]' : '';
    lines.push(`  ${action.padEnd(22)} ${modeTag}${streamTag} ${op.cliMeta.summary}`);
  }
  lines.push('');
  lines.push(`Run "pq ${groupName} <action> --help" for command flags and schema details.`);
  return `${lines.join('\n')}\n`;
}

/**
 * Generate static command `--help` purely from `cliMeta` + `inputSchema`
 * (NEVER reads dynamic settings or secret status).
 *
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @returns {string}
 */
function formatOperationHelp(op) {
  const cmdPath = op.cliMeta.path.join(' ');
  const positionals = Array.isArray(op.cliMeta.positionals) ? op.cliMeta.positionals : [];
  const positionalUsage = positionals
    .map((pos) => {
      const token = pos.variadic ? `${pos.name}...` : pos.name;
      return pos.required ? `<${token}>` : `[${token}]`;
    })
    .join(' ');

  const usageLine = positionalUsage
    ? `Usage: pq ${cmdPath} ${positionalUsage} [options]`
    : `Usage: pq ${cmdPath} [options]`;

  const lines = [
    usageLine,
    '',
    op.cliMeta.summary,
    '',
    `Operation ID: ${op.operationId}`,
    `Mode:         ${op.readOnly ? 'Read-Only' : `Write (Class ${op.writeClass})`}`,
    `Streaming:    ${op.cliMeta.supportsJsonl ? 'Supports --jsonl progress events' : 'Single result (supports --json and --jsonl envelope)'}`,
  ];

  if (positionals.length > 0) {
    lines.push('');
    lines.push('Positionals:');
    for (const pos of positionals) {
      const label = pos.variadic ? `${pos.name}...` : pos.name;
      const req = pos.required ? ' (required)' : '';
      const desc = pos.description ? `  ${pos.description}` : '';
      lines.push(`  ${label.padEnd(18)}${req}${desc}`);
    }
  }

  const properties = op.inputSchema && typeof op.inputSchema === 'object' && !Array.isArray(op.inputSchema)
    ? /** @type {Record<string, Record<string, unknown>>} */ (op.inputSchema.properties || {})
    : {};
  const requiredSet = new Set(Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : []);
  const flags = Array.isArray(op.cliMeta.flags) ? op.cliMeta.flags : [];

  lines.push('');
  lines.push('Options:');
  if (flags.length === 0) {
    lines.push('  (no operation-specific flags)');
  } else {
    for (const rawFlag of flags) {
      if (!rawFlag || typeof rawFlag !== 'object') continue;
      const flag = /** @type {Record<string, any>} */ (rawFlag);
      const paramName = typeof flag.paramName === 'string' ? flag.paramName : '';
      const propSchema = paramName && properties[paramName] ? properties[paramName] : {};
      const typeLabel = flag.type === 'boolean' ? '' : ` <${flag.type || 'string'}>`;
      const flagDisplay = `--${flag.name}${typeLabel}`;
      const tags = [];
      if (flag.required || (paramName && requiredSet.has(paramName))) tags.push('required');
      if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
        tags.push(`enum: ${propSchema.enum.join('|')}`);
      } else if (Array.isArray(flag.enum) && flag.enum.length > 0) {
        tags.push(`enum: ${flag.enum.join('|')}`);
      }
      if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
        tags.push(`default: ${JSON.stringify(propSchema.default)}`);
      } else if (Object.prototype.hasOwnProperty.call(flag, 'default')) {
        tags.push(`default: ${JSON.stringify(flag.default)}`);
      }
      const desc = typeof flag.description === 'string'
        ? flag.description
        : (typeof propSchema.description === 'string' ? propSchema.description : '');
      const metaSuffix = tags.length > 0 ? ` [${tags.join('; ')}]` : '';
      lines.push(`  ${flagDisplay.padEnd(28)} ${desc}${metaSuffix}`.trimEnd());
    }
  }

  if (op.operationId === 'backup.export' || op.mcpMeta.name === 'export_backup') {
    lines.push('');
    lines.push('Backup Password Security:');
    lines.push('  --password-stdin             Read encryption password from stdin (recommended for scripts)');
    lines.push('  Note: Passing plaintext --password on argv is strictly forbidden (INVALID_ARGS).');
  }

  lines.push('');
  lines.push('Global Options:');
  lines.push('  --data-dir <dir>             Override PaperQuay data directory');
  lines.push('  --input-json <json|@file>    Provide parameters as JSON object or @file');
  if (!op.readOnly) {
    lines.push('  --allow-parallel             Allow parallel write while desktop app is running');
  }
  lines.push('  --json | --jsonl             Structured output mode');
  lines.push('  -h, --help                   Show this static help');

  return `${lines.join('\n')}\n`;
}

/**
 * Format `pq list-commands` human-readable table.
 * @param {Array<{ command: string; operationId: string; readOnly: boolean; writeClass: string; supportsJsonl: boolean; summary: string }>} entries
 * @returns {string}
 */
function formatHumanCommandList(entries) {
  const lines = [`Available commands (${entries.length}):`, ''];
  for (const entry of entries) {
    const modeTag = entry.readOnly ? 'RO   ' : `W:${entry.writeClass}  `;
    const streamTag = entry.supportsJsonl ? 'jsonl' : '     ';
    lines.push(`  ${entry.command.padEnd(32)} ${modeTag} ${streamTag} ${entry.summary}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Format `pq capabilities` human-readable summary.
 * @param {Record<string, unknown>} capabilities
 * @returns {string}
 */
function formatHumanCapabilities(capabilities) {
  const lines = [
    `PaperQuay CLI Capabilities (v${String(capabilities.version || 'unknown')})`,
    `  Profile:                ${String(capabilities.profile || 'full')}`,
    `  Operations:             ${String(capabilities.operationCount ?? capabilities.toolCount ?? 0)} (${String(capabilities.readOnlyCount ?? 0)} RO, ${String(capabilities.writeCount ?? 0)} W)`,
    `  Tool Names Hash:        ${String(capabilities.toolNamesHash || '')}`,
    `  Parallel Write Mode:    ${String(capabilities.parallelWriteMode || 'strict')}`,
    `  Batch Indexing:         ${capabilities.supportsBatchIndex ? 'available' : 'unavailable'}`,
    `  PDF Rebuild Runner:     ${capabilities.rebuildRunnerAvailable ? 'available' : 'unavailable'}`,
    `  PDF.js Runtime:         ${capabilities.pdfjsAvailable ? 'available' : 'unavailable'}`,
  ];
  return `${lines.join('\n')}\n`;
}

module.exports = {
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
  resolveExtendedCliExitCode,
  sanitizeCliError,
  stripUtf8Bom,
};
