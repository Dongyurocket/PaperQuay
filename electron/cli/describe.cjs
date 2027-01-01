'use strict';

/**
 * Static CLI Introspection (`pq describe`) & MCP-to-CLI Name Rewriting.
 *
 * 100% static: ZERO config reads, ZERO secret reads, ZERO service instantiation.
 * Avoids eagerly requiring `buildUnifiedCatalog.cjs` / `mcpTools.cjs` at module load
 * time so cold-start `--help` and `describe` remain lightweight (<50ms).
 */

/**
 * @typedef {import('../core/operationCatalog.cjs').OperationCatalog} OperationCatalog
 * @typedef {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} NormalizedOperationDefinition
 */

/**
 * @typedef {{
 *   name: string;
 *   alias?: string;
 *   paramName: string;
 *   type: string;
 *   required: boolean;
 *   description: string;
 *   enum?: readonly unknown[];
 *   default?: unknown;
 *   nullable?: boolean;
 *   cliOnly?: boolean;
 * }} DescribedFlag
 */

/**
 * @typedef {{
 *   name: string;
 *   required: boolean;
 *   variadic: boolean;
 *   description: string;
 * }} DescribedPositional
 */

/**
 * @typedef {{
 *   command: string;
 *   operationId: string;
 *   aliases: string[];
 *   domain: string;
 *   readOnly: boolean;
 *   writeClass: string;
 *   supportsJsonl: boolean;
 *   summary: string;
 *   positionals: DescribedPositional[];
 *   flags: DescribedFlag[];
 *   inputSchema: Record<string, unknown>;
 *   prerequisites: string[];
 *   examples: string[];
 * }} OperationDescription
 */

/**
 * @typedef {{
 *   shorthand: string;
 *   actionValue: string;
 *   command: string;
 *   summary: string;
 * }} ManageShorthandSpec
 */

/** @type {WeakMap<object, { map: Map<string, string>; regex: RegExp | null }>} */
const catalogRewriteCache = new WeakMap();

/** @type {{ map: Map<string, string>; regex: RegExp | null } | null} */
let fallbackRewriteEntry = null;

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Escape a literal string for safe embedding in a `RegExp`.
 * @param {string} str
 * @returns {string}
 */
function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Convert camelCase or snake_case identifier to kebab-case CLI token.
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
 * Compile a longest-match-first word-boundary regex for a name map.
 * @param {Map<string, string>} map
 * @returns {RegExp | null}
 */
function compileRewriteRegex(map) {
  const names = [...map.keys()]
    .filter((name) => typeof name === 'string' && name.length > 0)
    .sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  if (names.length === 0) return null;
  const pattern = `\\b(${names.map(escapeRegExp).join('|')})\\b`;
  return new RegExp(pattern, 'g');
}

/**
 * Build a Map from every registered MCP snake_case tool name in `catalog`
 * to its canonical `pq <group> <action>` CLI command.
 *
 * @param {OperationCatalog | readonly NormalizedOperationDefinition[] | null | undefined} catalog
 * @returns {Map<string, string>}
 */
function buildMcpToCliNameMap(catalog) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!catalog) return map;

  /** @type {readonly NormalizedOperationDefinition[]} */
  let ops = [];
  if (Array.isArray(catalog)) {
    ops = catalog;
  } else if (typeof /** @type {OperationCatalog} */ (catalog).list === 'function') {
    ops = /** @type {OperationCatalog} */ (catalog).list();
  }

  for (const op of ops) {
    const mcpName = op?.mcpMeta?.name;
    const cliPath = op?.cliMeta?.path;
    if (typeof mcpName === 'string' && mcpName.trim() && Array.isArray(cliPath) && cliPath.length > 0) {
      map.set(mcpName.trim(), `pq ${cliPath.join(' ')}`);
    }
  }
  return map;
}

/**
 * Lazily build a fallback MCP-to-CLI map from `CANONICAL_TOOL_MAPPINGS` only
 * when a caller invokes rewriting without passing a `catalog`.
 * @returns {{ map: Map<string, string>; regex: RegExp | null }}
 */
function getFallbackRewriteEntry() {
  if (fallbackRewriteEntry) return fallbackRewriteEntry;
  /** @type {Map<string, string>} */
  const map = new Map();
  try {
    const { CANONICAL_TOOL_MAPPINGS } = require('../core/buildUnifiedCatalog.cjs');
    if (CANONICAL_TOOL_MAPPINGS && typeof CANONICAL_TOOL_MAPPINGS === 'object') {
      for (const [mcpName, entry] of Object.entries(CANONICAL_TOOL_MAPPINGS)) {
        if (entry && Array.isArray(entry.path) && entry.path.length > 0) {
          map.set(mcpName, `pq ${entry.path.join(' ')}`);
        }
      }
    }
  } catch {
    // Graceful empty fallback if catalog mapping module is unavailable.
  }
  fallbackRewriteEntry = { map, regex: compileRewriteRegex(map) };
  return fallbackRewriteEntry;
}

/**
 * Resolve cached `{ map, regex }` for a catalog (or fallback mappings when omitted).
 * @param {OperationCatalog | readonly NormalizedOperationDefinition[] | null | undefined} catalog
 * @returns {{ map: Map<string, string>; regex: RegExp | null }}
 */
function getRewriteEntry(catalog) {
  if (!catalog || typeof catalog !== 'object') {
    return getFallbackRewriteEntry();
  }
  const cached = catalogRewriteCache.get(catalog);
  if (cached) return cached;
  const map = buildMcpToCliNameMap(catalog);
  const entry = { map, regex: compileRewriteRegex(map) };
  catalogRewriteCache.set(catalog, entry);
  return entry;
}

/**
 * Rewrite every registered snake_case MCP tool name in `text` to its canonical
 * `pq <group> <action>` command using longest-match-first word boundaries.
 *
 * Technical non-tool identifiers (`page_index`, `rag_nodes`, `rag_chunks`,
 * `paper_references`, `author_aliases`, `pdf_attachment_history`, `mineru_status`, etc.)
 * are untouched because they are not registered MCP tool names in the catalog.
 *
 * @param {string} text
 * @param {OperationCatalog | readonly NormalizedOperationDefinition[] | null | undefined} [catalog]
 * @returns {string}
 */
function rewriteMcpNamesToCli(text, catalog) {
  if (typeof text !== 'string' || !text) {
    return text == null ? '' : String(text);
  }
  const { map, regex } = getRewriteEntry(catalog);
  if (!regex || map.size === 0) return text;
  return text.replace(regex, (match) => map.get(match) || match);
}

/**
 * Deep-clone a JSON Schema object while scrubbing MCP tool names from all
 * `description` strings.
 *
 * @param {unknown} node
 * @param {OperationCatalog | readonly NormalizedOperationDefinition[] | null | undefined} catalog
 * @returns {unknown}
 */
function scrubSchemaDescriptions(node, catalog) {
  if (Array.isArray(node)) {
    return node.map((item) => scrubSchemaDescriptions(item, catalog));
  }
  if (!isPlainObject(node)) {
    return node;
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'description' && typeof value === 'string') {
      out[key] = rewriteMcpNamesToCli(value, catalog);
    } else {
      out[key] = scrubSchemaDescriptions(value, catalog);
    }
  }
  return out;
}

/**
 * Extract expanded shorthand actions for a `<group> manage` operation
 * (e.g. `pq category manage --action create` -> `pq category create`).
 *
 * @param {NormalizedOperationDefinition} op
 * @returns {ManageShorthandSpec[]}
 */
function getManageShorthandActions(op) {
  if (!op || !Array.isArray(op.cliMeta?.path) || op.cliMeta.path.length < 2) {
    return [];
  }
  const [group, actionSeg] = op.cliMeta.path;
  if (actionSeg !== 'manage') return [];

  const props = isPlainObject(op.inputSchema?.properties) ? op.inputSchema.properties : {};
  const actionProp = isPlainObject(props.action) ? props.action : null;
  const enumValues = Array.isArray(actionProp?.enum) ? actionProp.enum : [];

  /** @type {ManageShorthandSpec[]} */
  const shorthands = [];
  for (const rawAction of enumValues) {
    if (typeof rawAction !== 'string' || !rawAction.trim()) continue;
    const actionValue = rawAction.trim();
    const shorthand = toKebabCase(actionValue);
    shorthands.push({
      shorthand,
      actionValue,
      command: `${group} ${shorthand}`,
      summary: `Shorthand for "pq ${group} manage --action ${actionValue}"`,
    });
  }
  return shorthands;
}

/**
 * Produce a realistic placeholder token for a positional argument.
 * @param {{ name: string; variadic?: boolean }} pos
 * @param {Record<string, any>} propSchema
 * @returns {string}
 */
function exampleValueForPositional(pos, propSchema) {
  const name = pos.name;
  if (name === 'query') return '"rotor aeroacoustics"';
  if (name === 'paths' || name === 'filePaths') return '"./paper.pdf"';
  if (name === 'paperId') return '<paperId>';
  if (name === 'paperIds') return '<paperId>';
  if (name === 'noteId') return '<noteId>';
  if (name === 'folderId') return '<folderId>';
  if (name === 'sessionId') return '<sessionId>';
  if (name === 'jobId') return '<jobId>';
  if (name === 'itemKey') return '<itemKey>';
  if (name === 'blockId') return '<blockId>';
  if (name === 'name') return '"Reading Notes"';
  if (Array.isArray(propSchema?.enum) && propSchema.enum.length > 0) {
    return String(propSchema.enum[0]);
  }
  return `<${name}>`;
}

/**
 * Produce a realistic placeholder value for a required CLI flag.
 * @param {DescribedFlag} flag
 * @param {Record<string, any>} propSchema
 * @returns {string | null}
 */
function exampleValueForFlag(flag, propSchema) {
  if (flag.type === 'boolean') return null;
  if (Array.isArray(flag.enum) && flag.enum.length > 0) {
    return String(flag.enum[0]);
  }
  if (Array.isArray(propSchema?.enum) && propSchema.enum.length > 0) {
    return String(propSchema.enum[0]);
  }
  if (flag.type === 'number') {
    if (typeof flag.default === 'number') return String(flag.default);
    return flag.paramName.toLowerCase().includes('updatedat') ? '1735689600000' : '10';
  }
  if (flag.type === 'json') {
    return "'{}'";
  }
  if (flag.type === 'array') {
    if (flag.paramName.toLowerCase().includes('path')) return '"./paper.pdf"';
    if (flag.paramName.toLowerCase().includes('paper')) return '<paperId>';
    return `<${flag.paramName}>`;
  }
  if (flag.paramName === 'destinationPath') return '"/path/to/library.pqbackup"';
  if (flag.paramName === 'filePath' || flag.paramName === 'sourcePath') return '"./paper.pdf"';
  if (flag.paramName === 'title') return '"Reading Note"';
  if (flag.paramName === 'content') return '"Key findings..."';
  if (flag.paramName === 'name') return '"Aeroacoustics"';
  return `<${flag.paramName}>`;
}

/**
 * Build 1–2 realistic, syntactically valid `pq ...` usage examples for an operation.
 *
 * @param {NormalizedOperationDefinition} op
 * @param {{
 *   presetInput?: Record<string, unknown>;
 *   resolvedPath?: readonly string[];
 * }} [options]
 * @returns {string[]}
 */
function buildCommandExamples(op, options = {}) {
  const presetInput = isPlainObject(options.presetInput) ? options.presetInput : {};
  const pathParts = Array.isArray(options.resolvedPath) && options.resolvedPath.length > 0
    ? options.resolvedPath.map((s) => String(s))
    : [...op.cliMeta.path];
  const baseCmd = `pq ${pathParts.join(' ')}`;

  const properties = isPlainObject(op.inputSchema?.properties) ? op.inputSchema.properties : {};
  const requiredSet = new Set(Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : []);
  const positionals = Array.isArray(op.cliMeta.positionals) ? op.cliMeta.positionals : [];
  const positionalNames = new Set(positionals.map((p) => p.name));

  // Hand-tuned high-frequency examples that remain strictly valid against schema.
  const cliKey = pathParts.join(' ');
  if (cliKey === 'paper search') {
    return [
      'pq paper search "rotor aeroacoustics" --limit 10 --json',
      'pq paper search --fields id,title,year --json',
    ];
  }
  if (cliKey === 'rag search') {
    return [
      'pq rag search "boundary layer transition" --limit 5 --json',
      'pq rag search "tip vortex noise" --paper-ids <paperId> --json',
    ];
  }
  if (cliKey === 'index run') {
    return [
      'pq index run <paperId> --jsonl',
      'pq index run --all --index-mode lexical --json',
    ];
  }
  if (cliKey === 'mineru figure' || op.operationId === 'mineru.figure') {
    return [
      'pq mineru figure <paperId> <blockId> --json',
      'pq mineru figure <paperId> <blockId> --out ./figure.png --json',
    ];
  }
  if (cliKey === 'backup export' || op.operationId === 'backup.export') {
    return [
      'pq backup export --destination-path /path/to/library.pqbackup --password-stdin --json',
    ];
  }

  /** @type {string[]} */
  const primaryParts = [baseCmd];
  /** @type {Set<string>} */
  const satisfiedParams = new Set(Object.keys(presetInput));

  // Add required positionals (or the first optional positional if no required params exist).
  let addedPositional = false;
  for (const pos of positionals) {
    if (satisfiedParams.has(pos.name)) continue;
    if (pos.required) {
      primaryParts.push(exampleValueForPositional(pos, properties[pos.name] || {}));
      satisfiedParams.add(pos.name);
      addedPositional = true;
    }
  }
  if (!addedPositional && positionals.length > 0 && requiredSet.size === 0) {
    const firstPos = positionals[0];
    if (!satisfiedParams.has(firstPos.name)) {
      primaryParts.push(exampleValueForPositional(firstPos, properties[firstPos.name] || {}));
      satisfiedParams.add(firstPos.name);
    }
  }

  // Add required flags not already provided via positionals or presetInput.
  const rawFlags = Array.isArray(op.cliMeta.flags) ? op.cliMeta.flags : [];
  for (const rawFlag of rawFlags) {
    if (!isPlainObject(rawFlag)) continue;
    const paramName = typeof rawFlag.paramName === 'string' ? rawFlag.paramName : '';
    const flagName = typeof rawFlag.name === 'string' ? rawFlag.name : toKebabCase(paramName);
    if (!flagName || satisfiedParams.has(paramName) || positionalNames.has(paramName)) continue;
    const isRequired = Boolean(rawFlag.required || (paramName && requiredSet.has(paramName)));
    if (!isRequired) continue;

    const propSchema = paramName && isPlainObject(properties[paramName]) ? properties[paramName] : {};
    /** @type {DescribedFlag} */
    const flagDesc = {
      name: flagName,
      paramName,
      type: String(rawFlag.type || 'string'),
      required: true,
      description: '',
      ...(Array.isArray(rawFlag.enum) ? { enum: rawFlag.enum } : {}),
      ...(Object.prototype.hasOwnProperty.call(rawFlag, 'default') ? { default: rawFlag.default } : {}),
    };
    const val = exampleValueForFlag(flagDesc, propSchema);
    if (val === null) {
      primaryParts.push(`--${flagName}`);
    } else {
      primaryParts.push(`--${flagName} ${val}`);
    }
    satisfiedParams.add(paramName);
  }

  const examples = [`${primaryParts.join(' ')} --json`];

  if (op.cliMeta.supportsJsonl) {
    examples.push(`${primaryParts.join(' ')} --jsonl`);
  } else if (op.readOnly && Object.prototype.hasOwnProperty.call(properties, 'limit')) {
    const withLimit = primaryParts.some((part) => part.startsWith('--limit'))
      ? primaryParts
      : [...primaryParts, '--limit 10'];
    examples.push(`${withLimit.join(' ')} --format table`);
  }

  return examples;
}

/**
 * Derive static prerequisites for an operation (zero dynamic config reads).
 *
 * @param {NormalizedOperationDefinition} op
 * @param {Record<string, any>} properties
 * @returns {string[]}
 */
function buildPrerequisites(op, properties) {
  /** @type {string[]} */
  const prerequisites = [];

  if (!op.readOnly) {
    if (op.writeClass === 'B' || op.writeClass === 'C') {
      prerequisites.push(
        `Write Class ${op.writeClass}: pass --allow-parallel when PaperQuay desktop is running (optimistic version tokens may be required).`,
      );
    } else {
      prerequisites.push(
        'Write Class A: pass --allow-parallel when PaperQuay desktop is running.',
      );
    }
  }

  if (
    Object.prototype.hasOwnProperty.call(properties, 'previewVersion') ||
    Object.prototype.hasOwnProperty.call(properties, 'planHash')
  ) {
    if (op.cliMeta.path[0] === 'attachment' && op.cliMeta.path[1] === 'normalize') {
      prerequisites.push('Run "pq attachment preview-normalize --json" first (or pass --from-preview last).');
    } else if (op.cliMeta.path[0] === 'paper' && op.cliMeta.path[1] === 'delete') {
      prerequisites.push('Run "pq paper preview-delete <paperIds...> --json" first (or pass --from-preview last).');
    } else if (op.cliMeta.path[0] === 'attachment') {
      prerequisites.push('Run "pq attachment preview" first to obtain previewVersion/expectedUpdatedAt/requestId (or pass --from-preview last).');
    }
  }

  if (op.operationId === 'backup.export' || op.mcpMeta.name === 'export_backup') {
    prerequisites.push(
      'Provide password via --password-stdin, interactive terminal, or --credential-ref (plaintext --password on argv is forbidden).',
    );
  }

  if (op.operationId === 'mineru.parse' || op.mcpMeta.name === 'trigger_mineru_parse') {
    prerequisites.push('Requires a configured MinerU API token in PaperQuay Settings.');
  }

  if (op.operationId === 'overview.generate' || op.mcpMeta.name === 'generate_document_overview') {
    prerequisites.push('Requires a configured Summary/QA LLM preset in PaperQuay Settings.');
  }

  return prerequisites;
}

/**
 * Produce a 100% static machine-readable description of a catalog operation
 * (used by `pq describe <group> <action> --json` and `pq schema`).
 *
 * @param {NormalizedOperationDefinition} op
 * @param {{
 *   catalog?: OperationCatalog | readonly NormalizedOperationDefinition[];
 *   presetInput?: Record<string, unknown>;
 *   resolvedPath?: readonly string[];
 * }} [options]
 * @returns {OperationDescription}
 */
function describeOperation(op, options = {}) {
  const catalog = options.catalog;
  const presetInput = isPlainObject(options.presetInput) ? options.presetInput : {};
  const presetKeys = new Set(Object.keys(presetInput));
  const pathParts = Array.isArray(options.resolvedPath) && options.resolvedPath.length > 0
    ? options.resolvedPath.map((s) => String(s))
    : [...op.cliMeta.path];
  const canonicalCommand = op.cliMeta.path.join(' ');
  const resolvedCommand = pathParts.join(' ');

  const rawSchema = isPlainObject(op.inputSchema) ? op.inputSchema : { type: 'object', properties: {} };
  const properties = isPlainObject(rawSchema.properties) ? rawSchema.properties : {};
  const requiredSet = new Set(Array.isArray(rawSchema.required) ? rawSchema.required : []);

  // Build scrubbed inputSchema, narrowing any preset fields (e.g. `action`) accurately.
  const scrubbedSchema = /** @type {Record<string, any>} */ (scrubSchemaDescriptions(rawSchema, catalog));
  if (presetKeys.size > 0 && isPlainObject(scrubbedSchema.properties)) {
    for (const [presetKey, presetVal] of Object.entries(presetInput)) {
      if (isPlainObject(scrubbedSchema.properties[presetKey])) {
        scrubbedSchema.properties[presetKey] = {
          ...scrubbedSchema.properties[presetKey],
          const: presetVal,
        };
      }
    }
    if (Array.isArray(scrubbedSchema.required)) {
      const remainingReq = scrubbedSchema.required.filter((req) => !presetKeys.has(String(req)));
      if (remainingReq.length > 0) {
        scrubbedSchema.required = remainingReq;
      } else {
        delete scrubbedSchema.required;
      }
    }
  }

  /** @type {DescribedPositional[]} */
  const positionals = (Array.isArray(op.cliMeta.positionals) ? op.cliMeta.positionals : []).map((pos) => {
    const propSchema = isPlainObject(properties[pos.name]) ? properties[pos.name] : {};
    const rawDesc = typeof pos.description === 'string' && pos.description.trim()
      ? pos.description.trim()
      : (typeof propSchema.description === 'string' ? propSchema.description.trim() : '');
    return {
      name: pos.name,
      required: Boolean(pos.required),
      variadic: Boolean(pos.variadic),
      description: rewriteMcpNamesToCli(rawDesc, catalog),
    };
  });

  const rawFlags = Array.isArray(op.cliMeta.flags) ? op.cliMeta.flags : [];
  /** @type {DescribedFlag[]} */
  const flags = [];
  for (const rawFlag of rawFlags) {
    if (!isPlainObject(rawFlag)) continue;
    const paramName = typeof rawFlag.paramName === 'string' ? rawFlag.paramName : '';
    if (paramName && presetKeys.has(paramName)) {
      // Omit preset parameters (such as `--action` on `pq category create`).
      continue;
    }
    const propSchema = paramName && isPlainObject(properties[paramName]) ? properties[paramName] : {};
    const rawTypes = Array.isArray(propSchema.type) ? propSchema.type : [propSchema.type];
    const nullable = rawTypes.includes('null');
    const rawDesc = typeof rawFlag.description === 'string' && rawFlag.description.trim()
      ? rawFlag.description.trim()
      : (typeof propSchema.description === 'string' ? propSchema.description.trim() : '');

    /** @type {DescribedFlag} */
    const flag = {
      name: typeof rawFlag.name === 'string' ? rawFlag.name : toKebabCase(paramName),
      ...(typeof rawFlag.alias === 'string' && rawFlag.alias ? { alias: rawFlag.alias } : {}),
      paramName,
      type: typeof rawFlag.type === 'string' ? rawFlag.type : 'string',
      required: Boolean(rawFlag.required || (paramName && requiredSet.has(paramName))),
      description: rewriteMcpNamesToCli(rawDesc, catalog),
    };

    if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
      flag.enum = [...propSchema.enum];
    } else if (Array.isArray(rawFlag.enum) && rawFlag.enum.length > 0) {
      flag.enum = [...rawFlag.enum];
    }
    if (Object.prototype.hasOwnProperty.call(propSchema, 'default')) {
      flag.default = propSchema.default;
    } else if (Object.prototype.hasOwnProperty.call(rawFlag, 'default')) {
      flag.default = rawFlag.default;
    }
    if (nullable) {
      flag.nullable = true;
    }
    flags.push(flag);
  }

  // Document CLI-only transport flags so agents discover them via `pq describe --json`.
  if (op.operationId === 'mineru.figure' || op.mcpMeta.name === 'read_paper_figure') {
    flags.push(
      {
        name: 'out',
        alias: 'o',
        paramName: 'out',
        type: 'string',
        required: false,
        cliOnly: true,
        description: 'Copy figure image bytes to destination file path',
      },
      {
        name: 'include-base64',
        paramName: 'includeBase64',
        type: 'boolean',
        required: false,
        default: false,
        cliOnly: true,
        description: 'Include raw base64 image payload in JSON output (omitted by default)',
      },
    );
  }

  if (op.operationId === 'backup.export' || op.mcpMeta.name === 'export_backup') {
    flags.push({
      name: 'password-stdin',
      paramName: 'passwordStdin',
      type: 'boolean',
      required: false,
      default: false,
      cliOnly: true,
      description: 'Read encryption password from stdin (plaintext --password on argv is strictly forbidden)',
    });
  }

  /** @type {string[]} */
  const aliases = [];
  if (resolvedCommand !== canonicalCommand) {
    aliases.push(canonicalCommand);
  } else {
    const shorthands = getManageShorthandActions(op);
    for (const item of shorthands) {
      aliases.push(item.command);
    }
  }

  const rawSummary = resolvedCommand !== canonicalCommand && typeof presetInput.action === 'string'
    ? `${op.cliMeta.summary} (preset action: ${presetInput.action})`
    : op.cliMeta.summary;

  return {
    command: resolvedCommand,
    operationId: op.operationId,
    aliases,
    domain: op.domain,
    readOnly: op.readOnly,
    writeClass: op.writeClass,
    supportsJsonl: Boolean(op.cliMeta.supportsJsonl),
    summary: rewriteMcpNamesToCli(rawSummary, catalog),
    positionals,
    flags,
    inputSchema: scrubbedSchema,
    prerequisites: buildPrerequisites(op, properties),
    examples: buildCommandExamples(op, { presetInput, resolvedPath: pathParts }),
  };
}

/**
 * Render an `OperationDescription` cleanly for terminal display.
 *
 * @param {OperationDescription} desc
 * @returns {string}
 */
function formatDescribeHuman(desc) {
  const lines = [
    `Command:      pq ${desc.command}`,
    `Operation ID: ${desc.operationId}`,
    `Domain:       ${desc.domain}`,
    `Mode:         ${desc.readOnly ? 'Read-Only' : `Write (Class ${desc.writeClass})`}`,
    `Streaming:    ${desc.supportsJsonl ? 'Supports --jsonl progress events' : 'Single result (--json / --jsonl envelope)'}`,
  ];

  if (Array.isArray(desc.aliases) && desc.aliases.length > 0) {
    lines.push(`Aliases:      ${desc.aliases.map((a) => `pq ${a}`).join(', ')}`);
  }

  lines.push('');
  lines.push(desc.summary);

  if (Array.isArray(desc.positionals) && desc.positionals.length > 0) {
    lines.push('');
    lines.push('Positionals:');
    for (const pos of desc.positionals) {
      const token = pos.variadic ? `${pos.name}...` : pos.name;
      const req = pos.required ? ' [required]' : '';
      const detail = pos.description ? ` ${pos.description}` : '';
      lines.push(`  ${token.padEnd(20)}${detail}${req}`.trimEnd());
    }
  }

  lines.push('');
  lines.push('Flags:');
  if (!Array.isArray(desc.flags) || desc.flags.length === 0) {
    lines.push('  (no operation-specific flags)');
  } else {
    for (const flag of desc.flags) {
      const aliasPrefix = flag.alias ? `-${flag.alias}, ` : '';
      const typeLabel = flag.type === 'boolean' ? '' : ` <${flag.type || 'string'}>`;
      const flagDisplay = `${aliasPrefix}--${flag.name}${typeLabel}`;
      /** @type {string[]} */
      const tags = [];
      if (flag.required) tags.push('required');
      if (flag.cliOnly) tags.push('cli-only');
      if (flag.nullable) tags.push('nullable');
      if (Array.isArray(flag.enum) && flag.enum.length > 0) {
        tags.push(`enum: ${flag.enum.join('|')}`);
      }
      if (Object.prototype.hasOwnProperty.call(flag, 'default')) {
        tags.push(`default: ${JSON.stringify(flag.default)}`);
      }
      const metaSuffix = tags.length > 0 ? ` [${tags.join('; ')}]` : '';
      lines.push(`  ${flagDisplay.padEnd(30)} ${flag.description}${metaSuffix}`.trimEnd());
    }
  }

  if (Array.isArray(desc.prerequisites) && desc.prerequisites.length > 0) {
    lines.push('');
    lines.push('Prerequisites:');
    for (const item of desc.prerequisites) {
      lines.push(`  - ${item}`);
    }
  }

  if (Array.isArray(desc.examples) && desc.examples.length > 0) {
    lines.push('');
    lines.push('Examples:');
    for (const ex of desc.examples) {
      lines.push(`  ${ex}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

module.exports = {
  buildCommandExamples,
  buildMcpToCliNameMap,
  describeOperation,
  formatDescribeHuman,
  getManageShorthandActions,
  rewriteMcpNamesToCli,
};
