'use strict';

const ANNOTATIONS_READ_LOCAL = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const ANNOTATIONS_READ_EMBEDDING = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
});

const ANNOTATIONS_WRITE_CREATE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

const ANNOTATIONS_WRITE_UPDATE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const ANNOTATIONS_WRITE_DESTRUCTIVE = Object.freeze({
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
});

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). When true, writes must carry the version they read (expectedUpdatedAt, expectedCategoryVersions, or previewVersion); a stale version is rejected with PAPER_CONFLICT/NOTE_CONFLICT instead of overwriting. Prefer closing the app when you cannot re-read versions.',
  default: false,
};

const EXPECTED_UPDATED_AT_SCHEMA = {
  type: ['number', 'object'],
  description:
    'The updatedAt value read from get_paper_details/list_categories. Required while PaperQuay is running. A single number applies to one record; an object maps paperId to updatedAt for batch tools. A mismatch is rejected with PAPER_CONFLICT and the current updatedAt.',
};



/**
 * Map a mutating tool's domain & method to its canonical external-write notification scope.
 * @param {string} domain
 * @param {string} method
 * @returns {'library' | 'notes' | 'graph' | 'rag' | 'settings'}
 */
function resolveWriteScope(domain, method) {
  if (domain === 'notes' || domain === 'notesGovernance') return 'notes';
  if (domain === 'annotationsAndQaWrite') {
    return method === 'manageAnnotations' ? 'notes' : 'library';
  }
  if (domain === 'overviewWrite') {
    return method === 'exportOverviewToNote' ? 'notes' : 'rag';
  }
  if (domain === 'ragIndexWrite' || domain === 'indexJobs' || domain === 'storageGovernance') {
    return 'rag';
  }
  if (domain === 'settingsAndBackup') return 'settings';
  if (method === 'manageGraphRelation') return 'graph';
  return 'library';
}
const MCP_ONLY_PARAM_NAMES = Object.freeze(['allowWhileAppRunning']);
const PATH_ARRAY_PARAM_NAMES = Object.freeze(['paths', 'filePaths', 'sourcePaths']);

const MCP_ONLY_PARAM_SET = new Set(MCP_ONLY_PARAM_NAMES);


/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}


/**
 * Convert camelCase / snake_case parameter name to kebab-case CLI flag name.
 * @param {string} name
 * @returns {string}
 */
function toKebabCase(name) {
  return String(name || '')
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase();
}


/**
 * Strip pure MCP protocol parameters (e.g. `allowWhileAppRunning`) from a JSON Schema
 * to produce the transport-neutral CLI schema projection.
 *
 * @param {Record<string, any>} inputSchema
 * @returns {Record<string, any>}
 */
function stripMcpOnlySchemaParams(inputSchema) {
  if (!isPlainObject(inputSchema)) {
    return { type: 'object', properties: {} };
  }
  const rawProps = isPlainObject(inputSchema.properties) ? inputSchema.properties : {};
  /** @type {Record<string, any>} */
  const filteredProps = {};
  for (const [key, propSchema] of Object.entries(rawProps)) {
    if (MCP_ONLY_PARAM_SET.has(key)) continue;
    filteredProps[key] = propSchema;
  }

  /** @type {Record<string, any>} */
  const out = {
    ...inputSchema,
    type: inputSchema.type || 'object',
    properties: filteredProps,
  };
  if (Array.isArray(inputSchema.required)) {
    const filteredRequired = inputSchema.required.filter(
      (req) => typeof req === 'string' && !MCP_ONLY_PARAM_SET.has(req),
    );
    if (filteredRequired.length > 0) {
      out.required = filteredRequired;
    } else {
      delete out.required;
    }
  }
  return out;
}


/**
 * Map a JSON Schema property type to a canonical `CliFlagSpec['type']`.
 * @param {Record<string, any>} propSchema
 * @returns {'string' | 'number' | 'boolean' | 'array' | 'json'}
 */
function mapSchemaToFlagType(propSchema) {
  if (!isPlainObject(propSchema)) return 'string';
  const types = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
  if (types.includes('array')) return 'array';
  if (types.includes('object')) return 'json';
  if (types.includes('boolean') && types.length === 1) return 'boolean';
  if ((types.includes('integer') || types.includes('number')) && !types.includes('string')) return 'number';
  return 'string';
}


/**
 * Derive `cliMeta.flags` from a filtered business `inputSchema`, excluding MCP-only params.
 * @param {Record<string, any>} cliInputSchema
 * @returns {Array<{
 *   name: string;
 *   paramName: string;
 *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
 *   description?: string;
 *   required?: boolean;
 *   default?: unknown;
 *   enum?: readonly unknown[];
 * }>}
 */
function deriveCliFlagsFromSchema(cliInputSchema) {
  const properties = isPlainObject(cliInputSchema?.properties) ? cliInputSchema.properties : {};
  const requiredSet = new Set(Array.isArray(cliInputSchema?.required) ? cliInputSchema.required : []);
  /** @type {Array<{
   *   name: string;
   *   paramName: string;
   *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
   *   description?: string;
   *   required?: boolean;
   *   default?: unknown;
   *   enum?: readonly unknown[];
   * }>} */
  const flags = [];

  for (const [paramName, rawSchema] of Object.entries(properties)) {
    if (MCP_ONLY_PARAM_SET.has(paramName)) continue;
    const propSchema = isPlainObject(rawSchema) ? rawSchema : {};
    /** @type {{
     *   name: string;
     *   paramName: string;
     *   type: 'string' | 'number' | 'boolean' | 'array' | 'json';
     *   description?: string;
     *   required?: boolean;
     *   default?: unknown;
     *   enum?: readonly unknown[];
     * }} */
    const flag = {
      name: toKebabCase(paramName),
      paramName,
      type: mapSchemaToFlagType(propSchema),
    };
    if (typeof propSchema.description === 'string' && propSchema.description.trim()) {
      flag.description = propSchema.description.trim();
    }
    if (requiredSet.has(paramName)) {
      flag.required = true;
    }
    if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
      flag.default = propSchema.default;
    }
    if (Array.isArray(propSchema.enum)) {
      flag.enum = [...propSchema.enum];
    }
    flags.push(flag);
  }

  return flags;
}



/**
 * Extract a concise first-sentence summary from a tool description.
 * @param {string} description
 * @param {string} fallback
 * @returns {string}
 */
function summarizeDescription(description, fallback) {
  const cleaned = String(description || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  const dotIdx = cleaned.indexOf('. ');
  const sentence = dotIdx > 0 && dotIdx <= 160 ? cleaned.slice(0, dotIdx + 1) : cleaned;
  return sentence.length <= 160 ? sentence : `${sentence.slice(0, 157)}...`;
}


/**
 * Fallback deterministic `operationId` and `cliMeta.path` for any newly registered
 * tool that is not yet in `CANONICAL_TOOL_MAPPINGS` or a domain `*_OPERATION_DEFINITIONS`.
 *
 * @param {string} toolName
 * @param {string} domain
 * @returns {{ operationId: string; path: string[] }}
 */
function deriveFallbackIdentity(toolName, domain) {
  const cleanDomain = toKebabCase(domain || 'tool').replace(/-write$/i, '') || 'tool';
  const parts = String(toolName || '').trim().split('_').filter(Boolean);
  if (parts.length <= 1) {
    const seg = toKebabCase(toolName) || 'run';
    return {
      operationId: `${cleanDomain}.${seg.replace(/-/g, '_')}`,
      path: [cleanDomain, seg],
    };
  }
  const kebabAll = parts.map((p) => p.toLowerCase()).join('-');
  return {
    operationId: `${cleanDomain}.${parts.join('_').toLowerCase()}`,
    path: [cleanDomain, kebabAll],
  };
}


/**
 * Infer writeClass when neither a domain operation definition nor a canonical mapping
 * specifies one.
 *
 * @param {boolean} readOnly
 * @param {Record<string, any>} annotations
 * @param {string | undefined} explicitWriteClass
 * @returns {'read' | 'A' | 'B' | 'C'}
 */
function inferWriteClass(readOnly, annotations, explicitWriteClass) {
  if (readOnly) return 'read';
  if (explicitWriteClass === 'A' || explicitWriteClass === 'B' || explicitWriteClass === 'C') {
    return explicitWriteClass;
  }
  if (annotations?.destructiveHint === true) return 'C';
  if (annotations?.idempotentHint === true) return 'B';
  return 'A';
}


/**
 * Collect any exported `*_OPERATION_DEFINITIONS` arrays from a list of modules or arrays.
 * @param {unknown[]} sources
 * @returns {Array<Record<string, any>>}
 */
function collectOperationDefinitions(sources) {
  /** @type {Array<Record<string, any>>} */
  const collected = [];
  for (const source of sources) {
    if (!source) continue;
    if (Array.isArray(source)) {
      for (const item of source) {
        if (isPlainObject(item) && typeof item.operationId === 'string') {
          collected.push(item);
        }
      }
      continue;
    }
    if (isPlainObject(source)) {
      if (typeof source.operationId === 'string' && isPlainObject(source.mcpMeta)) {
        collected.push(source);
        continue;
      }
      for (const [exportName, exportVal] of Object.entries(source)) {
        if (!exportName.endsWith('_OPERATION_DEFINITIONS') && exportName !== 'OPERATION_DEFINITIONS') {
          continue;
        }
        if (Array.isArray(exportVal)) {
          for (const item of exportVal) {
            if (isPlainObject(item) && typeof item.operationId === 'string') {
              collected.push(item);
            }
          }
        }
      }
    }
  }
  return collected;
}

module.exports = { summarizeDescription, deriveFallbackIdentity, inferWriteClass, collectOperationDefinitions, isPlainObject, toKebabCase, stripMcpOnlySchemaParams, deriveCliFlagsFromSchema, ANNOTATIONS_READ_LOCAL, ANNOTATIONS_READ_EMBEDDING, ANNOTATIONS_WRITE_CREATE, ANNOTATIONS_WRITE_UPDATE, ANNOTATIONS_WRITE_DESTRUCTIVE, ALLOW_WHILE_APP_RUNNING_SCHEMA, EXPECTED_UPDATED_AT_SCHEMA, MCP_ONLY_PARAM_NAMES, PATH_ARRAY_PARAM_NAMES, resolveWriteScope };
