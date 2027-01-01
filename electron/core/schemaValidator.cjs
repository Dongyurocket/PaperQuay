'use strict';

const { editDistance: sharedEditDistance } = require('./errorHints.cjs');

function applySchemaDefaults(name, args, tools) {
  const tool = tools.find((item) => item.name === name);
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (!tool) return source;

  /** @type {Record<string, any>} */
  const properties = tool.inputSchema && tool.inputSchema.properties
    ? tool.inputSchema.properties
    : {};
  let normalized = null;

  for (const [key, schema] of Object.entries(properties)) {
    if (!schema || typeof schema !== 'object') continue;
    if (!Object.prototype.hasOwnProperty.call(schema, 'default')) continue;
    if (source[key] !== undefined) continue;
    if (!normalized) normalized = { ...source };
    normalized[key] = schema.default;
  }

  return normalized || source;
}

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/** @param {string} toolName @param {unknown} args @returns {string[]} */
function detectUnknownArguments(toolName, args, tools) {
  if (!isPlainObject(args)) return [];
  const tool = tools.find((item) => item.name === toolName);
  if (!tool) return [];
  const properties = tool.inputSchema?.properties ?? {};
  return Object.keys(args).filter((key) => !Object.prototype.hasOwnProperty.call(properties, key));
}

function editDistance(left, right) {
  return sharedEditDistance(left, right);
}

function suggestArgumentKey(key, allowedKeys) {
  const normalized = String(key).toLowerCase();
  return allowedKeys
    .map((candidate) => {
      const candidateLower = candidate.toLowerCase();
      const distance = editDistance(key, candidate);
      const substring = candidateLower.includes(normalized) || normalized.includes(candidateLower);
      const caseMatch = candidateLower === normalized;
      const sameLetters = candidateLower.split('').sort().join('') === normalized.split('').sort().join('');
      return { candidate, distance, substring, caseMatch, sameLetters };
    })
    .filter((item) => item.caseMatch || item.substring || item.sameLetters || item.distance <= Math.max(2, Math.floor(String(key).length / 3)))
    .sort((a, b) => (
      Number(b.caseMatch) - Number(a.caseMatch)
      || Number(b.substring) - Number(a.substring)
      || Number(b.sameLetters) - Number(a.sameLetters)
      || a.distance - b.distance
      || a.candidate.localeCompare(b.candidate)
    ))
    .slice(0, 3)
    .map((item) => item.candidate);
}

function typeMatches(value, schema) {
  const types = Array.isArray(schema?.type) ? schema.type : [schema?.type];
  if (types.includes('null') && value === null) return true;
  if (value === null) return false;
  for (const type of types) {
    if (type === 'string' && typeof value === 'string') return true;
    if (type === 'integer' && Number.isSafeInteger(value)) return true;
    if (type === 'number' && typeof value === 'number' && Number.isFinite(value)) return true;
    if (type === 'boolean' && typeof value === 'boolean') return true;
    if (type === 'array' && Array.isArray(value)) return true;
    if (type === 'object' && isPlainObject(value)) return true;
  }
  return false;
}

/**
 * Validate a tool call before its handler is looked up or invoked.
 *
 * @param {string} name
 * @param {unknown} args
 * @returns {Record<string, any>}
 */
function validateToolArguments(name, args, tools, validateAttachments = false) {
  const tool = tools.find((item) => item.name === name);
  const allowedKeys = Object.keys(tool?.inputSchema?.properties ?? {});
  if (!tool) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), {
      code: 'UNKNOWN_TOOL',
      details: {
        tool: name,
        unknownKeys: [],
        allowedKeys: [],
        suggestions: {},
        issues: [{ path: '', keyword: 'tool', message: 'Tool is not registered.' }],
      },
    });
  }
  if (args !== undefined && !isPlainObject(args)) {
    throw Object.assign(new Error('Tool arguments must be a JSON object'), {
      code: 'INVALID_ARGUMENTS',
      details: {
        tool: name,
        unknownKeys: [],
        allowedKeys,
        suggestions: {},
        issues: [{ path: '', keyword: 'type', expected: 'object', actual: typeof args }],
      },
    });
  }
  const source = args === undefined ? {} : args;
  const unknownKeys = Object.keys(source).filter((key) => !allowedKeys.includes(key));
  const suggestions = Object.fromEntries(
    unknownKeys.map((key) => [key, suggestArgumentKey(key, allowedKeys)]),
  );
  /** @type {Array<{path: string, keyword: string, message?: string, [key: string]: any}>} */
  const issues = [];
  for (const required of tool.inputSchema?.required ?? []) {
    if (!Object.prototype.hasOwnProperty.call(source, required) || source[required] === undefined) {
      issues.push({ path: required, keyword: 'required', message: `${required} is required` });
    }
  }
  for (const [key, value] of Object.entries(source)) {
    const schema = tool.inputSchema?.properties?.[key];
    if (!schema) continue;
    if (!typeMatches(value, schema)) {
      issues.push({
        path: key,
        keyword: 'type',
        expected: schema.type,
        actual: Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value,
      });
      continue;
    }
    if (schema.enum && !schema.enum.includes(value)) {
      issues.push({ path: key, keyword: 'enum', allowed: schema.enum, actual: value });
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (schema.minimum !== undefined && value < schema.minimum) {
        issues.push({ path: key, keyword: 'minimum', minimum: schema.minimum, actual: value });
      }
      if (schema.maximum !== undefined && value > schema.maximum) {
        issues.push({ path: key, keyword: 'maximum', maximum: schema.maximum, actual: value });
      }
    }
    if (Array.isArray(value) && schema.items?.type) {
      value.forEach((item, index) => {
        if (!typeMatches(item, schema.items)) {
          issues.push({
            path: `${key}[${index}]`,
            keyword: 'type',
            expected: schema.items.type,
            actual: item === null ? 'null' : Array.isArray(item) ? 'array' : typeof item,
          });
        } else if (schema.items.enum && !schema.items.enum.includes(item)) {
          issues.push({ path: `${key}[${index}]`, keyword: 'enum', allowed: schema.items.enum, actual: item });
        }
      });
    }
  }
  if (validateAttachments && !issues.length && !unknownKeys.length) {
    issues.push(...require('../mcp/domains/pdfAttachments.cjs').validate(name, source));
  }
  if (unknownKeys.length > 0 || issues.length > 0) {
    const fragments = [
      unknownKeys.length > 0 ? `Unknown argument(s): ${unknownKeys.join(', ')}` : '',
      issues.map((issue) => issue.message || `${issue.path} is invalid`).join('; '),
    ].filter(Boolean);
    throw Object.assign(new Error(fragments.join('. ')), {
      code: 'INVALID_ARGUMENTS',
      details: { tool: name, unknownKeys, allowedKeys, suggestions, issues },
    });
  }
  return /** @type {Record<string, any>} */ (source);
}


module.exports = { applySchemaDefaults, detectUnknownArguments, validateToolArguments };
