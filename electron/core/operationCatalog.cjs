'use strict';

const crypto = require('node:crypto');

/**
 * Transport-Neutral Operation Catalog & CLI/MCP contract core.
 *
 * All PaperQuay operations are registered here once with transport-agnostic
 * metadata and handlers; MCP and `pq` CLI adapters project from the same
 * catalog without duplicating business logic or schemas.
 */

/** @typedef {'read' | 'A' | 'B' | 'C'} OperationWriteClass */
/** @typedef {'full' | 'core'} McpProfile */
/** @typedef {'started' | 'progress' | 'result' | 'error'} ProgressEventType */

/**
 * @typedef {{
 *   readOnlyHint?: boolean;
 *   destructiveHint?: boolean;
 *   idempotentHint?: boolean;
 *   openWorldHint?: boolean;
 *   [key: string]: unknown;
 * }} McpToolAnnotations
 */

/**
 * @typedef {{
 *   name: string;
 *   description: string;
 *   annotations: McpToolAnnotations;
 *   profiles?: McpProfile[];
 * }} OperationMcpMeta
 */

/**
 * @typedef {{
 *   name: string;
 *   description?: string;
 *   required?: boolean;
 *   variadic?: boolean;
 * }} CliPositionalSpec
 */

/**
 * @typedef {{
 *   name: string;
 *   alias?: string;
 *   type?: 'string' | 'number' | 'boolean' | 'array' | 'json';
 *   description?: string;
 *   required?: boolean;
 *   default?: unknown;
 * }} CliFlagSpec
 */

/**
 * @typedef {{
 *   path: string[];
 *   summary: string;
 *   positionals?: CliPositionalSpec[];
 *   flags?: CliFlagSpec[] | Record<string, unknown>;
 *   supportsJsonl?: boolean;
 * }} OperationCliMeta
 */

/**
 * @typedef {{
 *   signal?: AbortSignal;
 *   onProgress?: (event: ProgressEvent) => void;
 *   transport?: 'mcp' | 'cli' | 'internal' | string;
 *   [key: string]: unknown;
 * }} OperationContext
 */

/**
 * @typedef {{
 *   type: ProgressEventType;
 *   timestamp: string;
 *   payload: Record<string, unknown>;
 * }} ProgressEvent
 */

/**
 * @typedef {{
 *   operationId: string;
 *   domain: string;
 *   readOnly: boolean;
 *   writeClass: OperationWriteClass;
 *   inputSchema: Record<string, unknown>;
 *   mcpMeta: OperationMcpMeta;
 *   cliMeta: OperationCliMeta;
 *   validator?: (input: unknown, ctx?: OperationContext) => unknown;
 *   handler: (ctx: OperationContext, input: unknown) => unknown | Promise<unknown>;
 * }} OperationDefinitionInput
 */

/**
 * @typedef {{
 *   readonly operationId: string;
 *   readonly domain: string;
 *   readonly readOnly: boolean;
 *   readonly writeClass: OperationWriteClass;
 *   readonly inputSchema: Record<string, unknown>;
 *   readonly mcpMeta: Readonly<{
 *     name: string;
 *     description: string;
 *     annotations: Readonly<McpToolAnnotations>;
 *     profiles: readonly McpProfile[];
 *   }>;
 *   readonly cliMeta: Readonly<{
 *     path: readonly string[];
 *     summary: string;
 *     positionals: readonly CliPositionalSpec[];
 *     flags: readonly CliFlagSpec[] | Readonly<Record<string, unknown>>;
 *     supportsJsonl: boolean;
 *   }>;
 *   readonly validator: ((input: unknown, ctx?: OperationContext) => unknown) | null;
 *   readonly handler: (ctx: OperationContext, input: unknown) => unknown | Promise<unknown>;
 * }} NormalizedOperationDefinition
 */

/**
 * @typedef {Error & {
 *   code: string;
 *   exitCode: number;
 *   details?: Record<string, unknown>;
 *   toJSON: () => {
 *     code: string;
 *     message: string;
 *     exitCode: number;
 *     details?: Record<string, unknown>;
 *   };
 * }} OperationError
 */

/**
 * @typedef {{
 *   profile: McpProfile;
 *   count: number;
 *   toolCount: number;
 *   readOnlyCount: number;
 *   writeCount: number;
 *   toolNames: readonly string[];
 *   operationIds: readonly string[];
 *   sha256: string;
 *   toolNamesHash: string;
 * }} ProfileManifestSummary
 */

/**
 * @typedef {{
 *   readonly size: number;
 *   list: () => readonly NormalizedOperationDefinition[];
 *   listByDomain: (domain: string) => readonly NormalizedOperationDefinition[];
 *   listByProfile: (profile: McpProfile) => readonly NormalizedOperationDefinition[];
 *   listReadOnly: () => readonly NormalizedOperationDefinition[];
 *   listWrite: () => readonly NormalizedOperationDefinition[];
 *   has: (operationId: string) => boolean;
 *   get: (operationId: string) => NormalizedOperationDefinition | undefined;
 *   getByMcpName: (name: string) => NormalizedOperationDefinition | undefined;
 *   getByCliPath: (pathParts: readonly string[] | string) => NormalizedOperationDefinition | undefined;
 *   execute: (operationId: string, ctx?: OperationContext, input?: unknown) => Promise<unknown>;
 *   summarizeProfile: (profile?: McpProfile) => ProfileManifestSummary;
 * }} OperationCatalog
 */

const WRITE_CLASSES = Object.freeze(/** @type {readonly OperationWriteClass[]} */ (['read', 'A', 'B', 'C']));
const MCP_PROFILES = Object.freeze(/** @type {readonly McpProfile[]} */ (['full', 'core']));
const PROGRESS_EVENT_TYPES = Object.freeze(
  /** @type {readonly ProgressEventType[]} */ (['started', 'progress', 'result', 'error']),
);

const CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  INVALID_ARGS: 2,
  CONFLICT_OR_LOCK: 3,
  AUTH_OR_SECRET: 4,
  INTERRUPTED: 130,
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `${fieldName} must be a non-empty string`,
      { field: fieldName },
    );
  }
  return value.trim();
}

/**
 * Resolve a canonical CLI exit code from an error object or code string.
 * @param {unknown} error
 * @returns {number}
 */
function resolveCliExitCode(error) {
  if (error && typeof error === 'object') {
    const rawExit = /** @type {Record<string, unknown>} */ (error).exitCode;
    if (typeof rawExit === 'number' && Number.isInteger(rawExit) && rawExit >= 0) {
      return rawExit;
    }
  }

  const rawCode = typeof error === 'string'
    ? error
    : (error && typeof error === 'object' && typeof /** @type {Record<string, unknown>} */ (error).code === 'string'
      ? /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).code)
      : '');
  const code = rawCode.trim().toUpperCase();

  if (!code) {
    if (error && typeof error === 'object' && /** @type {Record<string, unknown>} */ (error).name === 'AbortError') {
      return CLI_EXIT_CODES.INTERRUPTED;
    }
    return CLI_EXIT_CODES.ERROR;
  }

  if (
    code === 'ABORT_ERR' ||
    code === 'ABORTED' ||
    code === 'CANCELLED' ||
    code === 'CANCELED' ||
    code === 'INTERRUPTED' ||
    code === 'SIGINT' ||
    code === 'SIGTERM'
  ) {
    return CLI_EXIT_CODES.INTERRUPTED;
  }

  if (
    code.startsWith('SECRET_') ||
    code.startsWith('AUTH_') ||
    code === 'SECURE_CREDENTIAL_REQUIRED' ||
    code === 'UNAUTHORIZED' ||
    code === 'FORBIDDEN' ||
    code === 'TOKEN_MISSING' ||
    code === 'API_KEY_MISSING'
  ) {
    return CLI_EXIT_CODES.AUTH_OR_SECRET;
  }

  if (
    code.includes('CONFLICT') ||
    code.includes('LOCK') ||
    code.includes('LEASE') ||
    code.includes('FENCING') ||
    code === 'BACKUP_RESTORE_PENDING' ||
    code === 'APP_RUNNING_WRITE_BLOCKED' ||
    code === 'WRITE_DISABLED'
  ) {
    return CLI_EXIT_CODES.CONFLICT_OR_LOCK;
  }

  if (
    code.startsWith('INVALID_') ||
    code.startsWith('VALIDATION_') ||
    code.startsWith('UNKNOWN_') ||
    code === 'SETTINGS_INVALID_PATCH' ||
    code === 'SETTINGS_UNKNOWN_KEY' ||
    code === 'MISSING_ARGUMENT'
  ) {
    return CLI_EXIT_CODES.INVALID_ARGS;
  }

  return CLI_EXIT_CODES.ERROR;
}

/**
 * Create a structured, transport-neutral operation error.
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {OperationError}
 */
function createOperationError(code, message, details) {
  const normalizedCode = typeof code === 'string' && code.trim() ? code.trim() : 'OPERATION_ERROR';
  const normalizedMessage = typeof message === 'string' && message.trim()
    ? message.trim()
    : normalizedCode;
  const formattedMessage = normalizedMessage.startsWith(`${normalizedCode}:`)
    ? normalizedMessage
    : `${normalizedCode}: ${normalizedMessage}`;

  const error = /** @type {OperationError} */ (new Error(formattedMessage));
  error.name = 'OperationError';
  error.code = normalizedCode;

  const explicitExitCode = isPlainObject(details) && typeof details.exitCode === 'number'
    ? details.exitCode
    : undefined;
  error.exitCode = explicitExitCode !== undefined
    ? explicitExitCode
    : resolveCliExitCode(normalizedCode);

  if (details !== undefined) {
    error.details = isPlainObject(details) ? { ...details } : { value: details };
  }

  error.toJSON = function toJSON() {
    return {
      code: this.code,
      message: this.message,
      exitCode: this.exitCode,
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  };

  return error;
}

/**
 * Create a canonical progress event for `--jsonl` streams and async job observers.
 * @param {ProgressEventType} type
 * @param {unknown} [payload]
 * @returns {ProgressEvent}
 */
function createProgressEvent(type, payload = {}) {
  if (!PROGRESS_EVENT_TYPES.includes(type)) {
    throw createOperationError(
      'INVALID_PROGRESS_EVENT',
      `Progress event type must be one of: ${PROGRESS_EVENT_TYPES.join(', ')}`,
      { type },
    );
  }

  /** @type {Record<string, unknown>} */
  let normalizedPayload;
  let timestamp = new Date().toISOString();

  if (payload instanceof Error) {
    const errObj = /** @type {Error & { code?: unknown; details?: unknown; exitCode?: unknown }} */ (payload);
    normalizedPayload = {
      code: typeof errObj.code === 'string' && errObj.code ? errObj.code : 'OPERATION_ERROR',
      message: errObj.message,
      exitCode: resolveCliExitCode(errObj),
      ...(errObj.details !== undefined ? { details: errObj.details } : {}),
    };
  } else if (isPlainObject(payload)) {
    normalizedPayload = { ...payload };
    if (typeof normalizedPayload.timestamp === 'string' && normalizedPayload.timestamp.trim()) {
      timestamp = normalizedPayload.timestamp.trim();
      delete normalizedPayload.timestamp;
    }
  } else if (payload === undefined || payload === null) {
    normalizedPayload = {};
  } else {
    normalizedPayload = { value: payload };
  }

  return Object.freeze({
    type,
    timestamp,
    payload: Object.freeze(normalizedPayload),
  });
}

/**
 * Validate and freeze a single operation definition.
 * @param {OperationDefinitionInput} def
 * @returns {NormalizedOperationDefinition}
 */
function defineOperation(def) {
  if (!isPlainObject(def)) {
    throw createOperationError('INVALID_OPERATION_DEFINITION', 'Operation definition must be a plain object');
  }

  const operationId = requireNonEmptyString(def.operationId, 'operationId');
  const domain = requireNonEmptyString(def.domain, 'domain');

  if (typeof def.readOnly !== 'boolean') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: readOnly must be a boolean`,
      { operationId, field: 'readOnly' },
    );
  }

  if (!WRITE_CLASSES.includes(def.writeClass)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: writeClass must be one of ${WRITE_CLASSES.join(', ')}`,
      { operationId, field: 'writeClass', writeClass: def.writeClass },
    );
  }

  if (def.readOnly && def.writeClass !== 'read') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: readOnly=true requires writeClass='read'`,
      { operationId, readOnly: def.readOnly, writeClass: def.writeClass },
    );
  }

  if (!def.readOnly && def.writeClass === 'read') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: readOnly=false requires writeClass in ['A', 'B', 'C']`,
      { operationId, readOnly: def.readOnly, writeClass: def.writeClass },
    );
  }

  if (!isPlainObject(def.inputSchema)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: inputSchema must be a JSON Schema object`,
      { operationId, field: 'inputSchema' },
    );
  }

  if (!isPlainObject(def.mcpMeta)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: mcpMeta must be a plain object`,
      { operationId, field: 'mcpMeta' },
    );
  }

  const mcpName = requireNonEmptyString(def.mcpMeta.name, `mcpMeta.name (${operationId})`);
  const mcpDescription = requireNonEmptyString(
    def.mcpMeta.description,
    `mcpMeta.description (${operationId})`,
  );

  if (!isPlainObject(def.mcpMeta.annotations)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: mcpMeta.annotations must be a plain object`,
      { operationId, field: 'mcpMeta.annotations' },
    );
  }

  if (
    def.mcpMeta.annotations.readOnlyHint !== undefined &&
    def.mcpMeta.annotations.readOnlyHint !== def.readOnly
  ) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: mcpMeta.annotations.readOnlyHint must match readOnly`,
      {
        operationId,
        readOnly: def.readOnly,
        readOnlyHint: def.mcpMeta.annotations.readOnlyHint,
      },
    );
  }

  const rawProfiles = def.mcpMeta.profiles === undefined ? ['full'] : def.mcpMeta.profiles;
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: mcpMeta.profiles must be a non-empty array of ${MCP_PROFILES.join(' | ')}`,
      { operationId, field: 'mcpMeta.profiles' },
    );
  }

  /** @type {McpProfile[]} */
  const normalizedProfiles = [];
  for (const profile of rawProfiles) {
    if (typeof profile !== 'string' || !MCP_PROFILES.includes(/** @type {McpProfile} */ (profile))) {
      throw createOperationError(
        'INVALID_OPERATION_DEFINITION',
        `Operation ${operationId}: invalid MCP profile "${String(profile)}"`,
        { operationId, profile },
      );
    }
    const typedProfile = /** @type {McpProfile} */ (profile);
    if (!normalizedProfiles.includes(typedProfile)) {
      normalizedProfiles.push(typedProfile);
    }
  }

  if (!isPlainObject(def.cliMeta)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: cliMeta must be a plain object`,
      { operationId, field: 'cliMeta' },
    );
  }

  if (!Array.isArray(def.cliMeta.path) || def.cliMeta.path.length === 0) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: cliMeta.path must be a non-empty string array`,
      { operationId, field: 'cliMeta.path' },
    );
  }

  /** @type {string[]} */
  const normalizedCliPath = [];
  for (const segment of def.cliMeta.path) {
    if (typeof segment !== 'string' || !segment.trim()) {
      throw createOperationError(
        'INVALID_OPERATION_DEFINITION',
        `Operation ${operationId}: cliMeta.path segments must be non-empty strings`,
        { operationId, field: 'cliMeta.path' },
      );
    }
    normalizedCliPath.push(segment.trim());
  }

  const cliSummary = requireNonEmptyString(def.cliMeta.summary, `cliMeta.summary (${operationId})`);

  if (def.cliMeta.positionals !== undefined && !Array.isArray(def.cliMeta.positionals)) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: cliMeta.positionals must be an array when provided`,
      { operationId, field: 'cliMeta.positionals' },
    );
  }

  if (
    def.cliMeta.flags !== undefined &&
    !Array.isArray(def.cliMeta.flags) &&
    !isPlainObject(def.cliMeta.flags)
  ) {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: cliMeta.flags must be an array or object when provided`,
      { operationId, field: 'cliMeta.flags' },
    );
  }

  if (def.cliMeta.supportsJsonl !== undefined && typeof def.cliMeta.supportsJsonl !== 'boolean') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: cliMeta.supportsJsonl must be a boolean when provided`,
      { operationId, field: 'cliMeta.supportsJsonl' },
    );
  }

  if (typeof def.handler !== 'function') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: handler must be a function`,
      { operationId, field: 'handler' },
    );
  }

  if (def.validator !== undefined && def.validator !== null && typeof def.validator !== 'function') {
    throw createOperationError(
      'INVALID_OPERATION_DEFINITION',
      `Operation ${operationId}: validator must be a function when provided`,
      { operationId, field: 'validator' },
    );
  }

  const normalizedFlags = Array.isArray(def.cliMeta.flags)
    ? Object.freeze(def.cliMeta.flags.map((flag) => (isPlainObject(flag) ? Object.freeze({ ...flag }) : flag)))
    : (isPlainObject(def.cliMeta.flags) ? Object.freeze({ ...def.cliMeta.flags }) : Object.freeze([]));

  const normalizedPositionals = Array.isArray(def.cliMeta.positionals)
    ? Object.freeze(
        def.cliMeta.positionals.map((pos) => (isPlainObject(pos) ? Object.freeze({ ...pos }) : pos)),
      )
    : Object.freeze([]);

  return Object.freeze({
    operationId,
    domain,
    readOnly: def.readOnly,
    writeClass: def.writeClass,
    inputSchema: { ...def.inputSchema },
    mcpMeta: Object.freeze({
      name: mcpName,
      description: mcpDescription,
      annotations: Object.freeze({
        readOnlyHint: def.readOnly,
        ...def.mcpMeta.annotations,
      }),
      profiles: Object.freeze(normalizedProfiles),
    }),
    cliMeta: Object.freeze({
      path: Object.freeze(normalizedCliPath),
      summary: cliSummary,
      positionals: /** @type {readonly CliPositionalSpec[]} */ (normalizedPositionals),
      flags: /** @type {readonly CliFlagSpec[] | Readonly<Record<string, unknown>>} */ (normalizedFlags),
      supportsJsonl: def.cliMeta.supportsJsonl === true,
    }),
    validator: def.validator ?? null,
    handler: def.handler,
  });
}

/**
 * Deterministic ASCII/codepoint sort comparator (locale-independent).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodepoint(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Build a deterministic manifest summary for an MCP profile (`full` or `core`).
 * Hash is computed as SHA-256 over the sorted tool names joined by `\n`.
 *
 * @param {OperationCatalog | readonly NormalizedOperationDefinition[]} catalog
 * @param {McpProfile} [profile]
 * @returns {ProfileManifestSummary}
 */
function buildProfileManifestSummary(catalog, profile = 'full') {
  if (!MCP_PROFILES.includes(profile)) {
    throw createOperationError(
      'INVALID_MCP_PROFILE',
      `Profile must be one of: ${MCP_PROFILES.join(', ')}`,
      { profile },
    );
  }

  /** @type {readonly NormalizedOperationDefinition[]} */
  let entries;
  if (Array.isArray(catalog)) {
    entries = catalog.filter((op) => op?.mcpMeta?.profiles?.includes(profile));
  } else if (catalog && typeof /** @type {OperationCatalog} */ (catalog).listByProfile === 'function') {
    entries = /** @type {OperationCatalog} */ (catalog).listByProfile(profile);
  } else if (catalog && typeof /** @type {OperationCatalog} */ (catalog).list === 'function') {
    entries = /** @type {OperationCatalog} */ (catalog).list().filter((op) => op.mcpMeta.profiles.includes(profile));
  } else {
    throw createOperationError(
      'INVALID_CATALOG',
      'buildProfileManifestSummary requires a catalog or operation array',
    );
  }

  const toolNames = entries.map((op) => op.mcpMeta.name).sort(compareCodepoint);
  const operationIds = entries.map((op) => op.operationId).sort(compareCodepoint);
  let readOnlyCount = 0;
  let writeCount = 0;
  for (const op of entries) {
    if (op.readOnly) {
      readOnlyCount += 1;
    } else {
      writeCount += 1;
    }
  }

  const sha256 = crypto
    .createHash('sha256')
    .update(toolNames.join('\n'), 'utf8')
    .digest('hex');

  return Object.freeze({
    profile,
    count: toolNames.length,
    toolCount: toolNames.length,
    readOnlyCount,
    writeCount,
    toolNames: Object.freeze(toolNames),
    operationIds: Object.freeze(operationIds),
    sha256,
    toolNamesHash: sha256,
  });
}

/**
 * Create an immutable, indexed Operation Catalog from operation definitions.
 * @param {Iterable<OperationDefinitionInput | NormalizedOperationDefinition>} entries
 * @returns {OperationCatalog}
 */
function createOperationCatalog(entries = []) {
  if (!entries || typeof entries[Symbol.iterator] !== 'function') {
    throw createOperationError('INVALID_CATALOG', 'Catalog entries must be iterable');
  }

  /** @type {NormalizedOperationDefinition[]} */
  const list = [];
  /** @type {Map<string, NormalizedOperationDefinition>} */
  const byId = new Map();
  /** @type {Map<string, NormalizedOperationDefinition>} */
  const byMcpName = new Map();
  /** @type {Map<string, NormalizedOperationDefinition>} */
  const byCliPath = new Map();

  for (const rawEntry of entries) {
    const op = defineOperation(/** @type {OperationDefinitionInput} */ (rawEntry));
    if (byId.has(op.operationId)) {
      throw createOperationError(
        'DUPLICATE_OPERATION_ID',
        `Duplicate operationId: ${op.operationId}`,
        { operationId: op.operationId },
      );
    }
    if (byMcpName.has(op.mcpMeta.name)) {
      throw createOperationError(
        'DUPLICATE_MCP_TOOL_NAME',
        `Duplicate MCP tool name: ${op.mcpMeta.name}`,
        { name: op.mcpMeta.name, operationId: op.operationId },
      );
    }
    const cliKey = op.cliMeta.path.join(' ');
    if (byCliPath.has(cliKey)) {
      throw createOperationError(
        'DUPLICATE_CLI_PATH',
        `Duplicate CLI command path: ${cliKey}`,
        { path: [...op.cliMeta.path], operationId: op.operationId },
      );
    }

    list.push(op);
    byId.set(op.operationId, op);
    byMcpName.set(op.mcpMeta.name, op);
    byCliPath.set(cliKey, op);
  }

  const frozenList = Object.freeze(list);

  /** @type {OperationCatalog} */
  const catalog = Object.freeze({
    get size() {
      return frozenList.length;
    },
    list() {
      return frozenList;
    },
    listByDomain(domain) {
      const target = typeof domain === 'string' ? domain.trim() : '';
      return Object.freeze(frozenList.filter((op) => op.domain === target));
    },
    listByProfile(profile) {
      if (!MCP_PROFILES.includes(profile)) {
        throw createOperationError(
          'INVALID_MCP_PROFILE',
          `Profile must be one of: ${MCP_PROFILES.join(', ')}`,
          { profile },
        );
      }
      return Object.freeze(frozenList.filter((op) => op.mcpMeta.profiles.includes(profile)));
    },
    listReadOnly() {
      return Object.freeze(frozenList.filter((op) => op.readOnly));
    },
    listWrite() {
      return Object.freeze(frozenList.filter((op) => !op.readOnly));
    },
    has(operationId) {
      return byId.has(operationId);
    },
    get(operationId) {
      return byId.get(operationId);
    },
    getByMcpName(name) {
      return byMcpName.get(name);
    },
    getByCliPath(pathParts) {
      const key = Array.isArray(pathParts)
        ? pathParts.map((part) => String(part).trim()).filter(Boolean).join(' ')
        : String(pathParts ?? '').trim().replace(/\s+/g, ' ');
      return byCliPath.get(key);
    },
    async execute(operationId, ctx = {}, input = {}) {
      const op = byId.get(operationId);
      if (!op) {
        throw createOperationError(
          'UNKNOWN_OPERATION',
          `Unknown operationId: ${operationId}`,
          { operationId },
        );
      }
      const context = isPlainObject(ctx) ? ctx : {};
      if (context.signal && context.signal.aborted) {
        throw createOperationError('ABORTED', `Operation ${operationId} was aborted before execution`, {
          operationId,
          exitCode: CLI_EXIT_CODES.INTERRUPTED,
        });
      }
      const validatedInput = op.validator ? op.validator(input, context) : input;
      return op.handler(context, validatedInput);
    },
    summarizeProfile(profile = 'full') {
      return buildProfileManifestSummary(catalog, profile);
    },
  });

  return catalog;
}

module.exports = {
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
};
