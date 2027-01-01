'use strict';

/**
 * PaperQuay MCP tool registry.
 *
 * Tool schemas, dispatch, and JSON-RPC message handling live here so contract
 * tests can exercise them without spawning a stdio server. bin/paperquay-mcp.cjs
 * is only the transport: it parses CLI arguments, owns the service instance, and
 * writes JSON-RPC responses to stdout.
 */

const SERVER_NAME = 'paperquay-knowledge-mcp';
const SERVER_VERSION = require('../../package.json').version;
const { NOTES_CHARTER } = require('./notesCharter.cjs');
const { PROMPTS, getPrompt } = require('./prompts.cjs');
const {
  errorRecoveryHint: sharedErrorRecoveryHint,
  errorRetryable: sharedErrorRetryable,
} = require('../core/errorHints.cjs');
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * Negotiate an MCP protocol version with the client while preserving 2024-11-05
 * as the fallback default for older clients and contract tests.
 * @param {unknown} requested
 */
function resolveProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

const { ALL_OPERATION_SPECS, deriveCoreProfileToolNames, projectMcpToolDefinition, requiresAttachmentValidation } = require('../core/operations/index.cjs');
const { resolveWriteScope } = require('../core/operations/schemaHelpers.cjs');
const schemaValidator = require('../core/schemaValidator.cjs');
const MCP_PROFILES = Object.freeze(['full', 'core']);
const CORE_PROFILE_TOOL_NAMES = deriveCoreProfileToolNames();
const CORE_PROFILE_TOOL_SET = new Set(CORE_PROFILE_TOOL_NAMES);



/**
 * Resolve the active MCP tool profile (`full` default, or `core` via `PAPERQUAY_MCP_PROFILE=core`).
 * @param {unknown} [explicitProfile]
 * @returns {'full' | 'core'}
 */
function resolveMcpProfile(explicitProfile) {
  const raw = typeof explicitProfile === 'string' && explicitProfile.trim()
    ? explicitProfile.trim().toLowerCase()
    : String(process.env.PAPERQUAY_MCP_PROFILE || '').trim().toLowerCase();
  return raw === 'core' ? 'core' : 'full';
}
const definitions = ALL_OPERATION_SPECS.map((spec) => ({ ...projectMcpToolDefinition(spec), writeClass: spec.canonical.writeClass }));

const implementations = new WeakMap();

// Keep legacy service methods callable without creating a second unguarded entry point.
function bindToolImplementation(descriptor, execute) {
  function invoke(args = {}, ctx = undefined) {
    if (descriptor.domain === 'pdfAttachments' || descriptor.domain === 'translatedPdfs') {
      args = applySchemaDefaults(descriptor.name, validateToolArguments(descriptor.name, args));
    }
    return descriptor.handler(this, args, ctx);
  }
  implementations.set(invoke, execute);
  return invoke;
}

function guardWriteOperation(service, args, scope, conditional, execute, writeClass, ctx) {
  const guard = service.assertWritable(
    args.allowWhileAppRunning === true,
    writeClass && writeClass !== 'read' ? { writeClass } : undefined,
  );
  let recorded = false;
  function recordMutation() {
    if (recorded) return;
    recorded = true;
    service.markExternalWrite(scope);
  }
  // Scope the decision to this invocation while keeping the lazy DB on its owner.
  const runtime = Object.create(service, {
    writeGuard: { value: guard },
    recordMutation: { value: recordMutation },
    getLibraryStore: { value: () => service.getLibraryStore() },
  });
  function complete(result) {
    if (!conditional) recordMutation();
    return guard.warning && result && typeof result === 'object' && !Array.isArray(result)
      ? { ...result, warning: guard.warning } : result;
  }
  const result = ctx !== undefined ? execute(runtime, args, ctx) : execute(runtime, args);
  return result && typeof result.then === 'function' ? result.then(complete) : complete(result);
}

const TOOL_DESCRIPTORS = Object.freeze(definitions.map((/** @type {Record<string, any>} */ definition) => {
  const {
    name,
    domain,
    method,
    annotations,
    inputSchema,
    description,
    conditional = false,
  } = definition;
  const mutating = !annotations.readOnlyHint;
  const writeClass = mutating
    ? (definition.writeClass && definition.writeClass !== 'read'
      ? definition.writeClass
      : 'B')
    : 'read';
  const scope = resolveWriteScope(domain, method);
  if (mutating !== Object.hasOwn(inputSchema.properties, 'allowWhileAppRunning')) {
    throw new Error('Inconsistent MCP write policy for ' + name);
  }
  return Object.freeze({
    name, domain, method, annotations, mutating, writeClass, scope, description, schema: inputSchema,
    handler(service, args = {}, ctx = undefined) {
      const implementation = implementations.get(service[method]);
      const execute = implementation || ((runtime, options, callCtx) => (
        callCtx !== undefined ? runtime[method](options, callCtx) : runtime[method](options)
      ));
      if (!mutating) {
        const res = ctx !== undefined ? execute(service, args, ctx) : execute(service, args);
        return finishReadback(name, res);
      }
      const runGuarded = () => guardWriteOperation(service, args, scope, conditional, execute, writeClass, ctx);
      return execute.constructor?.name === 'AsyncFunction'
        ? Promise.resolve().then(runGuarded)
        : runGuarded();
    },
  });
}));

function finishReadback(name, result) {
  if (!['get_paper_details', 'get_paper_brief', 'get_papers_brief'].includes(name)) return result;
  return result && typeof result.then === 'function'
    ? result.then(enrichPaperReadback)
    : enrichPaperReadback(result);
}

function enrichPaperReadback(result) {
  if (!result || typeof result !== 'object') return result;
  if (Array.isArray(result.papers)) {
    return { ...result, papers: result.papers.map(enrichPaperReadback) };
  }
  const paper = result.paper && typeof result.paper === 'object'
    ? { ...result.paper }
    : result.id ? { ...result } : null;
  const attachments = Array.isArray(result.attachments) ? result.attachments : paper?.attachments;
  if (!Array.isArray(attachments)) return result;
  const originalCount = attachments.filter((attachment) => attachment.kind === 'pdf').length;
  const primaryAttachmentId = result.primaryAttachmentId ?? paper?.primaryAttachmentId ?? null;
  const sourceStatus = result.sourceStatus ?? paper?.sourceStatus
    ?? (originalCount > 1 ? 'ambiguous' : originalCount === 1 && primaryAttachmentId ? 'single' : 'missing');
  const enrichedAttachments = attachments.map((attachment) => ({
    ...attachment,
    role: attachment.role ?? ({
      pdf: 'original', 'translated-pdf': 'translated', 'version-pdf': 'version', 'supplementary-pdf': 'supplementary',
    }[attachment.kind] ?? 'unknown'),
    available: attachment.available ?? Boolean(attachment.storedPath && !attachment.missing),
  }));
  const source = {
    sourceStatus,
    sourceRevision: result.sourceRevision ?? paper?.sourceRevision ?? 0,
    sourcePaused: Boolean(result.sourcePaused ?? paper?.sourcePaused),
    primaryAttachmentId,
  };
  if (paper) return { ...result, paper: { ...paper, ...source }, attachments: enrichedAttachments, ...source };
  return { ...result, ...source, attachments: enrichedAttachments };
}

const descriptors = new Map(TOOL_DESCRIPTORS.map((tool) => [tool.name, tool]));
const TOOL_ANNOTATIONS = Object.freeze(Object.fromEntries(TOOL_DESCRIPTORS.map((tool) => [tool.name, tool.annotations])));
const TOOLS = TOOL_DESCRIPTORS.map(({ name, description, schema, annotations }) => ({
  name, description, inputSchema: schema, annotations,
}));

/**
 * Return the tool list exposed for the requested MCP profile (`full` or `core`).
 * @param {'full' | 'core' | string} [profile]
 */
function getToolsForProfile(profile) {
  const resolved = resolveMcpProfile(profile);
  if (resolved === 'core') {
    return TOOLS.filter((tool) => CORE_PROFILE_TOOL_SET.has(tool.name));
  }
  return TOOLS;
}

/**
 * Build concise MCP `initialize` instructions tailored to the active profile.
 * Never references tools excluded from the active profile.
 *
 * @param {{ serverVersion?: string; profile?: 'full' | 'core' | string; service?: any }} [options]
 * @returns {string}
 */
function buildServerInstructions({
  serverVersion = SERVER_VERSION,
  profile = undefined,
  service = undefined,
} = {}) {
  const activeProfile = resolveMcpProfile(profile);
  const activeTools = getToolsForProfile(activeProfile);
  let readOnlyCount = 0;
  for (const tool of activeTools) {
    if (TOOL_ANNOTATIONS[tool.name]?.readOnlyHint === true) readOnlyCount += 1;
  }
  const writeCount = activeTools.length - readOnlyCount;
  const parallelMode = typeof service?.isAutonomousParallelWriteEnabled === 'function'
    && service.isAutonomousParallelWriteEnabled()
    ? 'autonomous'
    : 'strict';
  const scopeNote = activeProfile === 'core'
    ? 'Core profile active (high-frequency search/read/index/parse/note/diagnostics subset); set PAPERQUAY_MCP_PROFILE=full for the complete toolset.'
    : 'Full profile active across library, RAG/indexing, MinerU, notes, graph, Zotero, storage, settings, and encrypted backup.';

  return [
    `PaperQuay Knowledge MCP v${serverVersion} (profile: ${activeProfile}, ${activeTools.length} tools: ${readOnlyCount} read-only / ${writeCount} write).`,
    scopeNote,
    'Secrets boundary: never send or request plaintext API keys, tokens, or custom endpoint URLs; inspect 3-boolean readiness via inspect_runtime_diagnostics or get_app_settings and runtime state via paperquay://server/capabilities.',
    `Parallel write guard (mode: ${parallelMode}): strict mode blocks writes while PaperQuay desktop is running unless allowWhileAppRunning: true is passed with fresh version tokens (expectedUpdatedAt/expectedRevision); PAPERQUAY_MCP_WRITE=off and pending backup restores always block writes.`,
    'Note integrity: preserve every paperquay://anchor/<id> link and noteAnchorBlock when calling update_note.',
  ].join(' ');
}

function createToolHandlers(service) {
  return Object.fromEntries(
    TOOL_DESCRIPTORS.map((tool) => [tool.name, (args, ctx = undefined) => handleToolCall(service, tool.name, args, ctx)]),
  );
}



/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function applySchemaDefaults(name, args) { return schemaValidator.applySchemaDefaults(name, args, TOOLS); }
function detectUnknownArguments(name, args) { return schemaValidator.detectUnknownArguments(name, args, TOOLS); }
function validateToolArguments(name, args) { return schemaValidator.validateToolArguments(name, args, TOOLS, requiresAttachmentValidation(name)); }

async function handleToolCall(service, name, args, ctx = undefined) {
  const validatedArgs = validateToolArguments(name, args);
  const descriptor = descriptors.get(name);
  if (!descriptor) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { code: 'UNKNOWN_TOOL' });
  }
  return descriptor.handler(service, applySchemaDefaults(name, validatedArgs), ctx);
}

const SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR = {
  "uri": "paperquay://server/capabilities",
  "name": "PaperQuay Server Capabilities",
  "description": "Runtime server capabilities: version, active MCP profile, toolCount, toolNamesHash, parallelWriteMode, supportsBatchIndex, rebuildRunnerAvailable, and pdfjsAvailable.",
  "mimeType": "application/json"
};
function buildServerCapabilitiesResource(service, options) {
  return require('./domains/diagnostics.cjs').buildServerCapabilitiesResource(service, options);
}

const RESOURCE_LIST = Object.freeze([
  {
    uri: 'paperquay://library/overview',
    name: 'library-overview',
    description: 'Current PaperQuay library, attachment, note, category, and RAG overview.',
    mimeType: 'application/json',
  },
  {
    uri: 'paperquay://notes/charter',
    name: 'notes-charter',
    description: 'PaperQuay Notes Charter: page types, anchor preservation, and evidence boundaries.',
    mimeType: 'text/markdown',
  },
  SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR,
]);

const RESOURCE_TEMPLATES = Object.freeze([
  {
    uriTemplate: 'paperquay://paper/{paperId}/brief',
    name: 'paper-brief',
    description: 'Lightweight deep-reading brief for a PaperQuay paper.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'paperquay://paper/{paperId}/outline',
    name: 'paper-outline',
    description: 'Structured MinerU/RAG outline for a PaperQuay paper.',
    mimeType: 'application/json',
  },
]);

function resourceNotFound(uri) {
  return Object.assign(new Error(`Resource not found: ${uri}`), {
    code: 'RESOURCE_NOT_FOUND',
    details: { uri },
  });
}

function readResource(service, uri, options = {}) {
  if (uri === 'paperquay://library/overview') {
    return { uri, mimeType: 'application/json', text: JSON.stringify(service.getLibraryOverview(), null, 2) };
  }
  if (uri === 'paperquay://notes/charter') {
    return { uri, mimeType: 'text/markdown', text: NOTES_CHARTER };
  }
  if (uri === SERVER_CAPABILITIES_RESOURCE_DESCRIPTOR.uri) {
    const activeProfile = resolveMcpProfile(options?.profile);
    const activeTools = getToolsForProfile(activeProfile);
    const capabilities = buildServerCapabilitiesResource(service, {
      serverVersion: options?.serverVersion || SERVER_VERSION,
      profile: activeProfile,
      toolNames: activeTools.map((tool) => tool.name),
    });
    return { uri, mimeType: 'application/json', text: JSON.stringify(capabilities, null, 2) };
  }
  const match = /^paperquay:\/\/paper\/([^/]+)\/(brief|outline)$/.exec(String(uri || ''));
  if (match) {
    const paperId = decodeURIComponent(match[1]);
    let data;
    try {
      data = match[2] === 'brief'
        ? service.getPaperBrief({ paperId })
        : service.getPaperOutline({ paperId });
    } catch (error) {
      if (/does not exist|not found/i.test(String(error?.message || ''))) {
        throw resourceNotFound(uri);
      }
      throw error;
    }
    return { uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) };
  }
  throw resourceNotFound(uri);
}

function errorCodeFor(error) {
  if (typeof error?.code === 'string' && error.code) {
    const code = error.code.toUpperCase();
    if (['VERSION_CONFLICT', 'STALE_VERSION'].includes(code)) return 'PAPER_CONFLICT';
    if (['SOURCE_REVISION_CONFLICT', 'STALE_SOURCE_REVISION'].includes(code)) return 'STALE_SOURCE';
    if (['NO_PRIMARY_ATTACHMENT', 'PRIMARY_PDF_MISSING'].includes(code)) return 'NO_PRIMARY_PDF';
    if (['SHARED_FILE_DELETE', 'SHARED_DELETE_BLOCKED'].includes(code)) return 'SHARED_FILE_CANNOT_BE_DELETED';
    if (['LOCATOR_LAYOUT_CONFLICT', 'PDF_LAYOUT_CONFLICT'].includes(code)) return 'LAYOUT_CONFLICT';
    if (['CONTENT_CHANGED_REQUIRES_REPLACE', 'UNVERIFIED_CONTENT_REQUIRES_REPLACE'].includes(code)) return 'PREVIEW_REQUIRED';
    if (code === 'PATH_NOT_AUTHORIZED') return 'FILE_PERMISSION_DENIED';
    if (['EACCES', 'EPERM'].includes(code)) return 'FILE_PERMISSION_DENIED';
    if (['EBUSY', 'ETXTBSY', 'FILE_LOCKED'].includes(code)) return 'FILE_LOCKED';
    return code;
  }
  const message = String(error?.message || '');
  if (/PAPERQUAY_MCP_WRITE=off|write tools are disabled/i.test(message)) return 'MCP_WRITE_DISABLED';
  if (/桌面应用正在运行|app.*running|parallel write/i.test(message)) return 'APP_RUNNING_WRITE_BLOCKED';
  if (/anchor|锚点/i.test(message)) return 'NOTE_ANCHOR_MISSING';
  if (/locked|sharing violation|being used by another process/i.test(message)) return 'FILE_LOCKED';
  if (/permission denied|access is denied|access denied/i.test(message)) return 'FILE_PERMISSION_DENIED';
  if (/conflict|stale version|版本冲突/i.test(message)) return 'PAPER_CONFLICT';
  return 'TOOL_EXECUTION_ERROR';
}

function errorRecoveryHint(code) {
  return sharedErrorRecoveryHint(code, { transport: 'mcp' });
}

function errorRetryable(code) {
  return sharedErrorRetryable(code);
}

function createErrorEnvelope(tool, error) {
  const errorCode = errorCodeFor(error);
  return {
    ok: false,
    errorCode,
    tool,
    message: String(error?.message || error || 'Tool execution failed'),
    retryable: errorRetryable(errorCode),
    details: error?.details && typeof error.details === 'object' ? error.details : {},
    recoveryHint: errorRecoveryHint(errorCode),
  };
}

function parseStructuredErrorText(text) {
  const source = String(text || '');
  const marker = source.lastIndexOf('\n{');
  if (marker < 0) return null;
  try {
    const parsed = JSON.parse(source.slice(marker + 1));
    return parsed && parsed.ok === false && parsed.errorCode ? parsed : null;
  } catch {
    return null;
  }
}

function supportsStructuredContent(protocolVersion) {
  return protocolVersion === '2025-03-26' || protocolVersion === '2025-06-18';
}

/**
 * Handle one decoded JSON-RPC message or JSON-RPC 2.0 batch array.
 *
 * @param {{
 *   service: object,
 *   message: unknown,
 *   sendResult: Function,
 *   sendError: Function,
 *   sendRaw?: Function,
 *   serverVersion?: string,
 *   session?: { protocolVersion?: string },
 *   protocolVersion?: string,
 *   profile?: 'full' | 'core' | string,
 * }} options
 */
async function handleSingleMessage({
  service,
  message,
  sendResult,
  sendError,
  serverVersion = SERVER_VERSION,
  session,
  protocolVersion,
  profile,
}) {
  if (!isPlainObject(message)) {
    sendError(null, -32600, 'Invalid Request');
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = message.id;
  const method = message.method;
  const params = isPlainObject(message.params) ? message.params : undefined;

  // JSON-RPC 2.0: explicit id: null (or non-string/non-number id) is invalid, not a notification.
  if (hasId && id !== undefined) {
    if (id === null || (typeof id !== 'string' && typeof id !== 'number')) {
      sendError(null, -32600, 'Invalid Request: request id must be a string or number');
      return;
    }
  }

  // JSON-RPC 2.0: every request or notification must have a non-empty string `method`.
  // Invalid objects like `{}` or `{"foo":"boo"}` (with no `id`) must return -32600, not be dropped.
  if (typeof method !== 'string' || !method) {
    sendError(hasId && id !== undefined ? id : null, -32600, 'Invalid Request: method must be a non-empty string');
    return;
  }

  // Notifications omit `id` (or `id === undefined`).
  if (!hasId || id === undefined) {
    if (method === 'notifications/initialized') {
      console.error('[PaperQuay MCP] Client initialized successfully.');
    }
    return;
  }

  const activeProfile = resolveMcpProfile(profile);

  try {
    switch (method) {
      case 'initialize': {
        const negotiatedProtocolVersion = resolveProtocolVersion(
          typeof params?.protocolVersion === 'string' ? params.protocolVersion : undefined,
        );
        if (session && typeof session === 'object') {
          session.protocolVersion = negotiatedProtocolVersion;
        }
        sendResult(id, {
          protocolVersion: negotiatedProtocolVersion,
          capabilities: {
            tools: {
              listChanged: false,
            },
            resources: {
              subscribe: false,
              listChanged: false,
            },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: SERVER_NAME,
            version: serverVersion,
          },
          instructions: buildServerInstructions({
            serverVersion,
            profile: activeProfile,
            service,
          }),
        });
        break;
      }

      case 'ping':
        sendResult(id, {});
        break;

      case 'tools/list':
        sendResult(id, {
          tools: getToolsForProfile(activeProfile),
        });
        break;

      case 'resources/list':
        sendResult(id, { resources: RESOURCE_LIST });
        break;

      case 'prompts/list':
        sendResult(id, { prompts: PROMPTS });
        break;

      case 'prompts/get': {
        const name = typeof params?.name === 'string' ? params.name : '';
        if (!name) { sendError(id, -32602, 'Prompt name is required'); break; }
        try { sendResult(id, getPrompt(name, params?.arguments ?? {})); }
        catch (promptError) { sendError(id, -32602, promptError?.message || String(promptError)); }
        break;
      }

      case 'resources/templates/list':
        sendResult(id, { resourceTemplates: RESOURCE_TEMPLATES });
        break;

      case 'resources/read': {
        const uri = typeof params?.uri === 'string' ? params.uri : '';
        if (!uri) {
          sendError(id, -32602, 'Resource URI is required');
          break;
        }
        try {
          sendResult(id, {
            contents: [readResource(service, uri, { serverVersion, profile: activeProfile })],
          });
        } catch (resourceError) {
          if (resourceError?.code === 'RESOURCE_NOT_FOUND') {
            sendError(id, -32002, resourceError.message, resourceError.details);
          } else {
            sendError(id, -32602, resourceError?.message || String(resourceError));
          }
        }
        break;
      }

      case 'tools/call': {
        const name = typeof params?.name === 'string' ? params.name : '';
        const toolArgs = params?.arguments;
        if (!name) {
          sendError(id, -32602, 'Tool name is required');
          break;
        }
        if (Object.prototype.hasOwnProperty.call(params || {}, 'arguments')
          && !isPlainObject(toolArgs)) {
          sendError(id, -32602, 'Tool arguments must be a JSON object');
          break;
        }
        try {
          if (activeProfile === 'core' && descriptors.has(name) && !CORE_PROFILE_TOOL_SET.has(name)) {
            throw Object.assign(
              new Error(`Tool "${name}" is not enabled in PAPERQUAY_MCP_PROFILE=core; set PAPERQUAY_MCP_PROFILE=full to enable it.`),
              { code: 'TOOL_NOT_IN_PROFILE', details: { tool: name, profile: activeProfile } },
            );
          }
          const data = await handleToolCall(service, name, toolArgs || {});
          const currentProtocolVersion = session?.protocolVersion || protocolVersion || DEFAULT_PROTOCOL_VERSION;
          if (name === 'read_paper_figure' && data && typeof data === 'object' && data.base64) {
            const { base64, mimeType, ...metadata } = data;
            sendResult(id, {
              content: [
                { type: 'text', text: JSON.stringify(metadata, null, 2) },
                { type: 'image', data: base64, mimeType: mimeType || 'image/jpeg' },
              ],
              isError: false,
              ...(supportsStructuredContent(currentProtocolVersion) && isPlainObject(metadata)
                ? { structuredContent: metadata }
                : {}),
            });
          } else {
            sendResult(id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(data, null, 2),
                },
              ],
              isError: false,
              ...(supportsStructuredContent(currentProtocolVersion) && isPlainObject(data)
                ? { structuredContent: data }
                : {}),
            });
          }
        } catch (toolError) {
          const rawMessage = String(toolError?.message ?? '');
          const envelope = createErrorEnvelope(name, toolError);
          const codePrefix = envelope.errorCode && !rawMessage.startsWith(`${envelope.errorCode}:`)
            ? `${envelope.errorCode}: `
            : '';
          const details = envelope.details && Object.keys(envelope.details).length > 0
            ? `\n${JSON.stringify(envelope.details)}`
            : '';
          const currentProtocolVersion = session?.protocolVersion || protocolVersion || DEFAULT_PROTOCOL_VERSION;
          sendResult(id, {
            content: [
              {
                type: 'text',
                text: `Error executing ${name}: ${codePrefix}${rawMessage}${details}\n${JSON.stringify(envelope, null, 2)}`,
              },
            ],
            isError: true,
            ...(supportsStructuredContent(currentProtocolVersion) ? { structuredContent: envelope } : {}),
          });
        }
        break;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
        break;
    }
  } catch (error) {
    console.error('[PaperQuay MCP] Unhandled error:', error);
    sendError(id, -32603, `Internal error: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * @param {{
 *   service: object,
 *   message: unknown,
 *   sendResult: Function,
 *   sendError: Function,
 *   sendRaw?: Function,
 *   serverVersion?: string,
 *   session?: { protocolVersion?: string },
 *   protocolVersion?: string,
 *   profile?: 'full' | 'core' | string,
 * }} options
 */
async function handleMessage({
  service,
  message,
  sendResult,
  sendError,
  sendRaw,
  serverVersion = SERVER_VERSION,
  session,
  protocolVersion,
  profile,
}) {
  if (Array.isArray(message)) {
    if (message.length === 0) {
      sendError(null, -32600, 'Invalid Request: empty batch');
      return;
    }
    /** @type {Array<Record<string, unknown>>} */
    const responses = [];
    for (const item of message) {
      await handleSingleMessage({
        service,
        message: item,
        serverVersion,
        session,
        protocolVersion,
        profile,
        sendResult: (id, result) => {
          responses.push({ jsonrpc: '2.0', id, result });
        },
        sendError: (id, code, msg, data) => {
          responses.push({
            jsonrpc: '2.0',
            id,
            error: { code, message: msg, ...(data !== undefined ? { data } : {}) },
          });
        },
      });
    }
    if (responses.length > 0) {
      if (typeof sendRaw === 'function') {
        sendRaw(responses);
      } else {
        for (const response of responses) {
          if ('result' in response) sendResult(response.id, response.result);
          else if (response.error && typeof response.error === 'object') {
            const err = /** @type {{ code: number, message: string, data?: unknown }} */ (response.error);
            sendError(response.id, err.code, err.message, err.data);
          }
        }
      }
    }
    return;
  }

  await handleSingleMessage({
    service,
    message,
    sendResult,
    sendError,
    serverVersion,
    session,
    protocolVersion,
    profile,
  });
}

module.exports = {
  SERVER_NAME,
  SERVER_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  MCP_PROFILES,
  CORE_PROFILE_TOOL_NAMES,
  resolveMcpProfile,
  getToolsForProfile,
  buildServerInstructions,
  resolveProtocolVersion,
  bindToolImplementation,
  TOOL_DESCRIPTORS,
  TOOL_ANNOTATIONS,
  TOOLS,
  PROMPTS,
  getPrompt,
  createToolHandlers,
  applySchemaDefaults,
  detectUnknownArguments,
  validateToolArguments,
  createErrorEnvelope,
  parseStructuredErrorText,
  RESOURCE_LIST,
  RESOURCE_TEMPLATES,
  readResource,
  handleToolCall,
  handleMessage,
};
