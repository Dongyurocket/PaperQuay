'use strict';

/**
 * Transport-neutral catalog projected from the static 105-operation specification.
 * Custom catalogs and extra domain operations remain injectable for integrations.
 * Runtime handlers are loaded only when an operation is invoked.
 */

const {
  createOperationCatalog,
  createOperationError,
  defineOperation,
} = require('./operationCatalog.cjs');
const { ALL_OPERATION_SPECS, deriveCanonicalToolMappings, projectDomainOperation, requiresAttachmentValidation } = require('./operations/index.cjs');
const schemaValidator = require('./schemaValidator.cjs');
const staticTools = ALL_OPERATION_SPECS.map((s) => ({ name: s.name, description: s.description, inputSchema: s.inputSchema, annotations: s.annotations }));
/** @type {Record<string, any>} */
const defaultMcpTools = {
  TOOLS: staticTools,
  TOOL_DESCRIPTORS: ALL_OPERATION_SPECS.map((s) => ({ ...s, handler: (service, args, ctx) => require('../mcp/mcpTools.cjs').handleToolCall(service, s.name, args, ctx) })),
  validateToolArguments: (name, args) => schemaValidator.validateToolArguments(name, args, staticTools, requiresAttachmentValidation(name)),
  applySchemaDefaults: (name, args) => schemaValidator.applySchemaDefaults(name, args, staticTools),
};
const ragIndexWriteDomain = {
  RAG_INDEX_OPERATION_DEFINITIONS: ALL_OPERATION_SPECS.filter((s) => s.domain === 'ragIndexWrite').map((s) => ({
    ...projectDomainOperation(s),
    handler: (ctx, input) => require('../mcp/domains/ragIndexWrite.cjs')[s.method](ctx.service, input || {}, ctx),
  })),
};

/**
 * Pure MCP protocol parameters that MUST NOT be exposed as CLI flags.
 * CLI injects parallel write authorization via global `--allow-parallel`.
 */
const { MCP_ONLY_PARAM_NAMES, PATH_ARRAY_PARAM_NAMES, isPlainObject, toKebabCase, stripMcpOnlySchemaParams, deriveCliFlagsFromSchema, summarizeDescription, deriveFallbackIdentity, inferWriteClass, collectOperationDefinitions } = require('./operations/schemaHelpers.cjs');

/**
 * @typedef {{
 *   operationId: string;
 *   path: readonly string[];
 *   writeClass?: 'read' | 'A' | 'B' | 'C';
 *   profiles?: readonly ('full' | 'core')[];
 *   supportsJsonl?: boolean;
 *   positionals?: readonly { name: string; description?: string; required?: boolean; variadic?: boolean }[];
 * }} StaticToolMapping
 */

/**
 * Canonical mapping table covering all 70 baseline + Batch C tools and all
 * 35 planned Wave 2 tools (total 105). Unknown future tools fall back cleanly
 * to a deterministic, collision-free mapping.
 *
 * @type {Readonly<Record<string, StaticToolMapping>>}
 */
const CANONICAL_TOOL_MAPPINGS = deriveCanonicalToolMappings();

/**
 * Build the unified transport-neutral `OperationCatalog` covering all registered
 * PaperQuay tools and domain operation definitions.
 *
 * @param {{
 *   mcpToolsModule?: Record<string, any>;
 *   extraOperations?: Array<Record<string, any>>;
 *   domainModules?: Array<Record<string, any>>;
 * }} [options]
 * @returns {import('./operationCatalog.cjs').OperationCatalog}
 */
function buildUnifiedCatalog(options = {}) {
  const mcpTools = options.mcpToolsModule || defaultMcpTools;
  const tools = Array.isArray(mcpTools.TOOLS) ? mcpTools.TOOLS : [];
  const toolAnnotations = isPlainObject(mcpTools.TOOL_ANNOTATIONS) ? mcpTools.TOOL_ANNOTATIONS : {};
  const toolDescriptors = Array.isArray(mcpTools.TOOL_DESCRIPTORS) ? mcpTools.TOOL_DESCRIPTORS : [];
  const descriptorByName = new Map(toolDescriptors.map((d) => [d.name, d]));

  const defaultDomainSources = [
    ragIndexWriteDomain,
    mcpTools,
  ];
  const explicitOpDefs = collectOperationDefinitions([
    ...defaultDomainSources,
    ...(Array.isArray(options.domainModules) ? options.domainModules : []),
    ...(Array.isArray(options.extraOperations) ? options.extraOperations : []),
  ]);

  /** @type {Map<string, Record<string, any>>} */
  const explicitOpByMcpName = new Map();
  for (const opDef of explicitOpDefs) {
    const mcpName = opDef?.mcpMeta?.name;
    if (typeof mcpName === 'string' && mcpName.trim()) {
      explicitOpByMcpName.set(mcpName.trim(), opDef);
    }
  }

  /** @type {Set<string>} */
  const usedOperationIds = new Set();
  /** @type {Set<string>} */
  const usedCliPaths = new Set();
  /** @type {Array<import('./operationCatalog.cjs').NormalizedOperationDefinition>} */
  const unifiedOperations = [];

  /** @param {Record<string, any>} tool */
  function registerFromMcpTool(tool) {
    const toolName = String(tool.name || '').trim();
    if (!toolName) return;

    const descriptor = descriptorByName.get(toolName) || null;
    const explicitOp = explicitOpByMcpName.get(toolName) || null;
    const canonical = CANONICAL_TOOL_MAPPINGS[toolName] || null;
    const annotations = isPlainObject(tool.annotations)
      ? tool.annotations
      : (isPlainObject(toolAnnotations[toolName])
        ? toolAnnotations[toolName]
        : (isPlainObject(explicitOp?.mcpMeta?.annotations) ? explicitOp.mcpMeta.annotations : { readOnlyHint: true }));

    const readOnly = annotations.readOnlyHint !== false;
    const domain = String(explicitOp?.domain || descriptor?.domain || 'general').trim() || 'general';
    const writeClass = inferWriteClass(
      readOnly,
      annotations,
      explicitOp?.writeClass || descriptor?.writeClass || canonical?.writeClass,
    );

    const rawSchema = isPlainObject(tool.inputSchema)
      ? tool.inputSchema
      : (isPlainObject(explicitOp?.inputSchema) ? explicitOp.inputSchema : { type: 'object', properties: {} });
    const mcpAcceptsAllowWhileAppRunning = Boolean(
      isPlainObject(rawSchema.properties) &&
      Object.prototype.hasOwnProperty.call(rawSchema.properties, 'allowWhileAppRunning'),
    );
    const cliInputSchema = stripMcpOnlySchemaParams(rawSchema);
    const cliFlags = deriveCliFlagsFromSchema(cliInputSchema);

    const fallback = deriveFallbackIdentity(toolName, domain);
    let operationId = String(
      explicitOp?.operationId || descriptor?.operationId || canonical?.operationId || fallback.operationId,
    ).trim();
    while (usedOperationIds.has(operationId)) {
      operationId = `${operationId}_alt`;
    }

    const rawCliPath = Array.isArray(explicitOp?.cliMeta?.path) && explicitOp.cliMeta.path.length > 0
      ? [...explicitOp.cliMeta.path]
      : (Array.isArray(descriptor?.cliMeta?.path) && descriptor.cliMeta.path.length > 0
        ? [...descriptor.cliMeta.path]
        : (Array.isArray(canonical?.path) && canonical.path.length > 0
          ? [...canonical.path]
          : [...fallback.path]));
    let cliPath = rawCliPath.map((seg) => String(seg).trim()).filter(Boolean);
    let cliPathKey = cliPath.join(' ');
    if (usedCliPaths.has(cliPathKey)) {
      cliPath = [cliPath[0] || domain, toKebabCase(toolName)];
      cliPathKey = cliPath.join(' ');
    }

    const positionals = Array.isArray(explicitOp?.cliMeta?.positionals) && explicitOp.cliMeta.positionals.length > 0
      ? explicitOp.cliMeta.positionals
      : (Array.isArray(canonical?.positionals) ? canonical.positionals : []);

    const supportsJsonl = Boolean(
      explicitOp?.cliMeta?.supportsJsonl === true ||
      descriptor?.cliMeta?.supportsJsonl === true ||
      canonical?.supportsJsonl === true,
    );

    const profiles = Array.isArray(explicitOp?.mcpMeta?.profiles) && explicitOp.mcpMeta.profiles.length > 0
      ? [...explicitOp.mcpMeta.profiles]
      : (Array.isArray(canonical?.profiles) && canonical.profiles.length > 0
        ? [...canonical.profiles]
        : ['full']);

    const description = String(
      tool.description || explicitOp?.mcpMeta?.description || `${toolName} operation`,
    ).trim();
    const summary = String(
      explicitOp?.cliMeta?.summary ||
      descriptor?.cliMeta?.summary ||
      summarizeDescription(description, `${cliPath.join(' ')} (${toolName})`),
    ).trim();

    /**
     * Unified business validator: strips MCP-only params if passed via CLI and validates
     * against the registered MCP schema (or explicit operation validator).
     * @param {unknown} rawInput
     * @param {import('./operationCatalog.cjs').OperationContext} [ctx]
     */
    const validator = (rawInput, ctx) => {
      const source = rawInput === undefined ? {} : rawInput;
      if (!isPlainObject(source)) {
        throw createOperationError('INVALID_ARGS', 'Operation input must be a JSON object', {
          operationId,
        });
      }

      if (ctx?.transport === 'cli') {
        for (const forbidden of MCP_ONLY_PARAM_NAMES) {
          if (Object.prototype.hasOwnProperty.call(source, forbidden)) {
            throw createOperationError(
              'INVALID_ARGS',
              `MCP-only parameter "${forbidden}" is not accepted by CLI; use --allow-parallel instead`,
              { operationId, parameter: forbidden },
            );
          }
        }
      }

      const validated = typeof mcpTools.validateToolArguments === 'function'
        ? mcpTools.validateToolArguments(toolName, source)
        : { ...source };
      const withDefaults = typeof mcpTools.applySchemaDefaults === 'function'
        ? mcpTools.applySchemaDefaults(toolName, validated)
        : validated;

      if (typeof explicitOp?.validator === 'function') {
        return explicitOp.validator(withDefaults, ctx);
      }
      return withDefaults;
    };

    /**
     * Unified handler: preserves `ctx.signal` / `ctx.onProgress` / `ctx.passwordProvider`
     * and injects `allowWhileAppRunning` at the transport boundary when `ctx.allowParallel` is set.
     * @param {import('./operationCatalog.cjs').OperationContext} ctx
     * @param {unknown} validatedInput
     */
    const handler = async (ctx, validatedInput) => {
      const service = ctx?.service;
      if (!service) {
        throw createOperationError(
          'INTERNAL_ERROR',
          `Operation ${operationId} requires ctx.service`,
          { operationId },
        );
      }

      /** @type {Record<string, any>} */
      const execArgs = isPlainObject(validatedInput) ? { ...validatedInput } : {};

      if (!readOnly && mcpAcceptsAllowWhileAppRunning && ctx?.allowParallel === true) {
        execArgs.allowWhileAppRunning = true;
      }

      if (descriptor && typeof descriptor.handler === 'function') {
        return descriptor.handler(service, execArgs, ctx);
      }

      if (typeof explicitOp?.handler === 'function') {
        return explicitOp.handler(ctx, execArgs);
      }

      if (typeof mcpTools.createToolHandlers === 'function') {
        const handlers = mcpTools.createToolHandlers(service);
        if (typeof handlers[toolName] === 'function') {
          return handlers[toolName](execArgs, ctx);
        }
      }

      throw createOperationError(
        'INTERNAL_ERROR',
        `No executable handler found for operation ${operationId} (${toolName})`,
        { operationId, toolName },
      );
    };

    usedOperationIds.add(operationId);
    usedCliPaths.add(cliPathKey);

    unifiedOperations.push(
      defineOperation({
        operationId,
        domain,
        readOnly,
        writeClass,
        inputSchema: cliInputSchema,
        mcpMeta: {
          name: toolName,
          description,
          annotations: { ...annotations, readOnlyHint: readOnly },
          profiles: /** @type {('full' | 'core')[]} */ (profiles),
        },
        cliMeta: {
          path: cliPath,
          summary,
          positionals: /** @type {any} */ (positionals),
          flags: cliFlags,
          supportsJsonl,
        },
        validator,
        handler,
      }),
    );
  }

  for (const tool of tools) {
    registerFromMcpTool(tool);
  }

  // Register any extra domain operations not yet listed in `mcpTools.TOOLS`
  // (e.g. during incremental Wave 2 development or custom test catalogs).
  const registeredMcpNames = new Set(unifiedOperations.map((op) => op.mcpMeta.name));
  for (const opDef of explicitOpDefs) {
    const mcpName = opDef?.mcpMeta?.name;
    if (typeof mcpName !== 'string' || !mcpName.trim() || registeredMcpNames.has(mcpName.trim())) {
      continue;
    }

    const cliInputSchema = stripMcpOnlySchemaParams(opDef.inputSchema);
    const cliFlags = deriveCliFlagsFromSchema(cliInputSchema);
    const readOnly = opDef.readOnly === true;
    const rawProps = isPlainObject(opDef.inputSchema?.properties) ? opDef.inputSchema.properties : {};
    const acceptsAllowWhileAppRunning = Object.prototype.hasOwnProperty.call(rawProps, 'allowWhileAppRunning');

    const wrappedHandler = async (
      /** @type {import('./operationCatalog.cjs').OperationContext} */ ctx,
      /** @type {unknown} */ input,
    ) => {
      /** @type {Record<string, any>} */
      const execArgs = isPlainObject(input) ? { ...input } : {};
      if (!readOnly && acceptsAllowWhileAppRunning && ctx?.allowParallel === true) {
        execArgs.allowWhileAppRunning = true;
      }
      return opDef.handler(ctx, execArgs);
    };

    unifiedOperations.push(
      defineOperation({
        operationId: opDef.operationId,
        domain: opDef.domain,
        readOnly,
        writeClass: opDef.writeClass,
        inputSchema: cliInputSchema,
        mcpMeta: {
          name: opDef.mcpMeta.name,
          description: opDef.mcpMeta.description,
          annotations: { ...opDef.mcpMeta.annotations, readOnlyHint: readOnly },
          profiles: opDef.mcpMeta.profiles ? [...opDef.mcpMeta.profiles] : ['full'],
        },
        cliMeta: {
          path: [...opDef.cliMeta.path],
          summary: opDef.cliMeta.summary,
          positionals: opDef.cliMeta.positionals ? [...opDef.cliMeta.positionals] : [],
          flags: cliFlags,
          supportsJsonl: opDef.cliMeta.supportsJsonl === true,
        },
        validator: (rawInput, ctx) => {
          const source = rawInput === undefined ? {} : rawInput;
          if (!isPlainObject(source)) {
            throw createOperationError('INVALID_ARGS', 'Operation input must be a JSON object', {
              operationId: opDef.operationId,
            });
          }
          if (ctx?.transport === 'cli') {
            for (const forbidden of MCP_ONLY_PARAM_NAMES) {
              if (Object.prototype.hasOwnProperty.call(source, forbidden)) {
                throw createOperationError(
                  'INVALID_ARGS',
                  `MCP-only parameter "${forbidden}" is not accepted by CLI; use --allow-parallel instead`,
                  { operationId: opDef.operationId, parameter: forbidden },
                );
              }
            }
          }
          return typeof opDef.validator === 'function' ? opDef.validator(source, ctx) : source;
        },
        handler: wrappedHandler,
      }),
    );
    registeredMcpNames.add(mcpName.trim());
  }

  return createOperationCatalog(unifiedOperations);
}

module.exports = {
  CANONICAL_TOOL_MAPPINGS,
  MCP_ONLY_PARAM_NAMES,
  PATH_ARRAY_PARAM_NAMES,
  buildUnifiedCatalog,
  deriveCliFlagsFromSchema,
  stripMcpOnlySchemaParams,
  toKebabCase,
};
