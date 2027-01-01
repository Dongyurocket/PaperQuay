'use strict';

/**
 * Shared MCP client & bundled skills diagnostics and atomic per-target sync.
 *
 * Used by both the desktop backend (`electron/backend/mcpClientConfig.cjs`) and
 * CLI maintenance scripts (`scripts/mcp-doctor.cjs`, `scripts/sync-mcp-config.cjs`,
 * `scripts/sync-skills.cjs`).
 *
 * Security & atomicity invariants:
 * - Validates realpath and rejects symlink targets / escaping paths before writing.
 * - Creates a unique timestamped `.bak` backup and verifies byte-for-byte readability
 *   before mutating any target file or skill directory.
 * - Writes via temp file + atomic rename; a failure on one client/target never
 *   corrupts or rolls back other independent targets.
 */

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { auditMcpBundle, verifyInstalledMcpBundle } = require('../mcpBundleManifest.cjs');
const { safeRealpathSync } = require('./pathUtils.cjs');

const SKILL_META_FILE = 'paperquay-skill.json';
const SKILL_PREFIX = 'paperquay-';

/**
 * Explicit whitelist of environment variable keys managed by PaperQuay.
 * In `env-free` mode, only keys in this whitelist are stripped; user-defined
 * custom environment variables are ALWAYS preserved.
 */
const PAPERQUAY_MANAGED_ENV_KEYS = Object.freeze([
  'ELECTRON_RUN_AS_NODE',
  'PAPERQUAY_MCP_ALLOW_PARALLEL',
]);
const PAPERQUAY_USER_POLICY_ENV_KEYS = Object.freeze([
  'PAPERQUAY_MCP_WRITE',
  'PAPERQUAY_MCP_PROFILE',
  'PAPERQUAY_DATA_DIR',
]);

/**
 * Return any user-defined PaperQuay policy env keys present in `env`.
 * @param {Record<string, string> | null | undefined} env
 * @returns {string[]}
 */
function findUserPolicyEnvKeys(env) {
  if (!env || typeof env !== 'object') return [];
  return PAPERQUAY_USER_POLICY_ENV_KEYS.filter(
    (key) => typeof env[key] === 'string' && env[key].trim().length > 0,
  );
}

/**
 * Guard against silently dropping user-declared policy env keys
 * (`PAPERQUAY_MCP_WRITE`, `PAPERQUAY_MCP_PROFILE`, `PAPERQUAY_DATA_DIR`).
 * @param {Record<string, string> | null | undefined} existingEnv
 * @param {Record<string, string> | null | undefined} nextEnv
 * @param {string} targetLabel
 * @param {{ dropEnvBlock?: boolean }} [options]
 */
function assertUserPolicyEnvPreserved(existingEnv, nextEnv, targetLabel, options = {}) {
  const existingPolicyKeys = findUserPolicyEnvKeys(existingEnv);
  if (existingPolicyKeys.length === 0) return;
  const droppedKeys = options?.dropEnvBlock === true
    ? existingPolicyKeys
    : existingPolicyKeys.filter(
      (key) => !nextEnv || !Object.prototype.hasOwnProperty.call(nextEnv, key) || nextEnv[key] !== existingEnv?.[key],
    );
  if (droppedKeys.length > 0) {
    throw new Error(
      `ENV_POLICY_CONFLICT: refusing to silently drop user policy env key(s) (${droppedKeys.join(', ')}) from ${targetLabel}`,
    );
  }
}

/**
 * @typedef {'proma-json' | 'mcpServers-json' | 'codex-toml'} McpConfigFormat
 */

/**
 * @typedef {'antigravity' | 'claude-code' | 'claude-desktop' | 'codex' | 'cursor' | 'proma' | 'workspace' | 'custom'} McpClientType
 */

/**
 * @typedef {{
 *   format: McpConfigFormat;
 *   command: string;
 *   args: string[];
 *   env: Record<string, string>;
 *   description: string | null;
 * }} ParsedMcpConfigEntry
 */

/**
 * @typedef {{
 *   id: string;
 *   clientType: McpClientType;
 *   label: string;
 *   configPath: string;
 *   format: McpConfigFormat;
 *   exists: boolean;
 *   configured: boolean;
 *   status: 'healthy' | 'needs-sync' | 'error' | 'not-configured';
 *   envFree: boolean;
 *   command: string;
 *   args: string[];
 *   env: Record<string, string>;
 *   entryScript: string;
 *   bundleDir: string;
 *   installedVersion: string | null;
 *   installedToolCount: number | null;
 *   installedToolNamesHash: string | null;
 *   schemaVersion: number | null;
 *   hasRunAsNode: boolean;
 *   hasParallelWrite: boolean;
 *   descriptionStale: boolean;
 *   stalePath: boolean;
 *   health: 'healthy' | 'warning' | 'error' | 'not-configured';
 *   needsSync: boolean;
 *   issues: string[];
 *   warnings: string[];
 *   notes: string[];
 * }} DetectedMcpClient
 */

/**
 * @typedef {{
 *   id: string;
 *   label: string;
 *   configPath: string;
 *   format: McpConfigFormat;
 *   action: 'create' | 'insert' | 'update' | 'up-to-date' | 'error';
 *   beforeSnippet: string;
 *   afterSnippet: string;
 *   fingerprint: string;
 *   error: string | null;
 * }} McpClientSyncPreviewItem
 */

/**
 * @typedef {{
 *   target: string;
 *   label?: string;
 *   status: 'updated' | 'up-to-date' | 'failed';
 *   backupPath: string | null;
 *   error: string | null;
 *   syncedSkills?: string[];
 * }} AtomicSyncItemResult
 */

/**
 * Deterministic ASCII/codepoint sort comparator (locale-independent).
 * Matches `electron/core/operationCatalog.cjs`.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
function compareCodepoint(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * Compute SHA-256 over sorted unique tool names joined by `\n`.
 * @param {readonly string[]} toolNames
 * @returns {string}
 */
function computeToolNamesHash(toolNames) {
  const sorted = [...new Set((Array.isArray(toolNames) ? toolNames : []).map((n) => String(n)))].sort(
    compareCodepoint,
  );
  return crypto.createHash('sha256').update(sorted.join('\n'), 'utf8').digest('hex');
}

/**
 * Compare two sets of tool names and return sorted missing / extra entries.
 * @param {readonly string[]} expectedNames
 * @param {readonly string[]} actualNames
 * @returns {{ missing: string[]; extra: string[]; inSync: boolean }}
 */
function diffToolNameSets(expectedNames, actualNames) {
  const expectedSet = new Set((expectedNames || []).map((n) => String(n)));
  const actualSet = new Set((actualNames || []).map((n) => String(n)));
  /** @type {string[]} */
  const missing = [];
  /** @type {string[]} */
  const extra = [];
  for (const name of expectedSet) {
    if (!actualSet.has(name)) missing.push(name);
  }
  for (const name of actualSet) {
    if (!expectedSet.has(name)) extra.push(name);
  }
  missing.sort(compareCodepoint);
  extra.sort(compareCodepoint);
  return { missing, extra, inSync: missing.length === 0 && extra.length === 0 };
}

/** @param {string} filePath */
function isExistingFile(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** @param {string} dirPath */
function isExistingDir(dirPath) {
  try {
    return Boolean(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} filePath
 * @returns {Record<string, any> | null}
 */
function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return /** @type {Record<string, any>} */ (parsed);
  } catch {
    return null;
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function quoteToml(value) {
  return JSON.stringify(String(value)).replaceAll('\u007f', '\\u007f');
}

/**
 * Strip trailing TOML comments while preserving `#` inside single/double quotes.
 * @param {string} rawLine
 * @returns {string}
 */
function stripTomlComment(rawLine) {
  const text = String(rawLine || '');
  let inDoubleQuote = false;
  let inSingleQuote = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inDoubleQuote) {
      if (ch === '\\' && index + 1 < text.length) {
        index += 1;
      } else if (ch === '"') {
        inDoubleQuote = false;
      }
    } else if (inSingleQuote) {
      if (ch === "'") {
        inSingleQuote = false;
      }
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === '#') {
      return text.slice(0, index);
    }
  }
  return text;
}

/**
 * @param {string} text
 * @param {string} targetChar
 * @returns {boolean}
 */
function hasUnquotedChar(text, targetChar) {
  let inDoubleQuote = false;
  let inSingleQuote = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (inDoubleQuote) {
      if (ch === '\\' && index + 1 < text.length) index += 1;
      else if (ch === '"') inDoubleQuote = false;
    } else if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false;
    } else if (ch === '"') {
      inDoubleQuote = true;
    } else if (ch === "'") {
      inSingleQuote = true;
    } else if (ch === targetChar) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} raw
 * @returns {string}
 */
function unescapeTomlBasicString(raw) {
  let output = '';
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch !== '\\' || index + 1 >= raw.length) {
      output += ch;
      continue;
    }
    const next = raw[index + 1];
    index += 1;
    switch (next) {
      case '\\': output += '\\'; break;
      case '"': output += '"'; break;
      case 'n': output += '\n'; break;
      case 'r': output += '\r'; break;
      case 't': output += '\t'; break;
      case 'b': output += '\b'; break;
      case 'f': output += '\f'; break;
      case 'u': {
        const hex = raw.slice(index + 1, index + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          output += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 4;
        } else {
          output += '\\u';
        }
        break;
      }
      case 'U': {
        const hex = raw.slice(index + 1, index + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          output += String.fromCodePoint(Number.parseInt(hex, 16));
          index += 8;
        } else {
          output += '\\U';
        }
        break;
      }
      default:
        output += `\\${next}`;
        break;
    }
  }
  return output;
}

/**
 * @param {string} text
 * @param {number} [startIndex]
 * @returns {{ value: string; nextIndex: number } | null}
 */
function parseTomlStringToken(text, startIndex = 0) {
  let index = startIndex;
  while (index < text.length && /\s/.test(text[index])) index += 1;
  if (index >= text.length) return null;
  const quote = text[index];
  if (quote === "'") {
    const end = text.indexOf("'", index + 1);
    if (end < 0) return null;
    return { value: text.slice(index + 1, end), nextIndex: end + 1 };
  }
  if (quote === '"') {
    let cursor = index + 1;
    while (cursor < text.length) {
      if (text[cursor] === '\\' && cursor + 1 < text.length) {
        cursor += 2;
        continue;
      }
      if (text[cursor] === '"') {
        return {
          value: unescapeTomlBasicString(text.slice(index + 1, cursor)),
          nextIndex: cursor + 1,
        };
      }
      cursor += 1;
    }
    return null;
  }
  return null;
}

/**
 * @param {string} argsText
 * @returns {string[]}
 */
function parseTomlStringArray(argsText) {
  const source = String(argsText || '');
  const openIndex = source.indexOf('[');
  if (openIndex < 0) return [];
  /** @type {string[]} */
  const items = [];
  let cursor = openIndex + 1;
  while (cursor < source.length) {
    while (cursor < source.length && /[\s,]/.test(source[cursor])) cursor += 1;
    if (cursor >= source.length || source[cursor] === ']') break;
    const token = parseTomlStringToken(source, cursor);
    if (!token) {
      cursor += 1;
      continue;
    }
    items.push(token.value);
    cursor = token.nextIndex;
  }
  return items;
}

/** @returns {never} */
function unsupportedToml() {
  throw new Error('TOML_PARSE_UNSUPPORTED: cannot safely update Codex config. Check table headers, duplicate keys and string-valued env entries.');
}

/** @typedef {{ raw: string; start: number; end: number }} CodexToken */

/**
 * Keep source offsets so edits never need to serialize unrelated TOML.
 * Comments and whitespace stay in the source between tokens.
 * @param {string} source
 */
function* codexStatements(source) {
  const pattern = /[ \t\uFEFF]+|#[^\r\n]*|\r?\n|"""|'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|[A-Za-z0-9_-]+|[^\s]/gy;
  /** @type {CodexToken[]} */
  let tokens = [];
  const stack = [];
  while (pattern.lastIndex < source.length) {
    const match = pattern.exec(source);
    if (!match) return unsupportedToml();
    let raw = match[0];
    if (raw.endsWith('\n')) {
      if (!stack.length && tokens.length) {
        yield { tokens, end: pattern.lastIndex };
        tokens = [];
      }
      continue;
    }
    if (/^[\s#]/.test(raw)) continue;
    if (raw === '"' || raw === "'") unsupportedToml();
    if (raw === '"""' || raw === "'''") {
      // Opaque multiline text (e.g. developer instructions) can contain
      // header lookalikes. It is never accepted as a managed string.
      const closing = raw === '"""' ? /\\[\s\S]|"{3,5}/g : /'{3,5}/g;
      closing.lastIndex = pattern.lastIndex;
      let end;
      do { end = closing.exec(source); } while (end?.[0].startsWith('\\'));
      if (!end) unsupportedToml();
      pattern.lastIndex = closing.lastIndex;
      raw = source.slice(match.index, pattern.lastIndex);
    }
    if (raw === '[' || raw === '{') stack.push(raw === '[' ? ']' : '}');
    if ((raw === ']' || raw === '}') && stack.pop() !== raw) unsupportedToml();
    tokens.push({ raw, start: match.index, end: pattern.lastIndex });
  }
  if (stack.length) unsupportedToml();
  if (tokens.length) yield { tokens, end: source.length };
}

/** @param {string} raw */
function codexString(raw) {
  if (!raw || [...raw].some((ch) => (ch < ' ' && ch !== '\t') || ch === '\x7f')) return unsupportedToml();
  if (raw.startsWith('"') && /\\(?:[^"\\btnfruU]|u(?![\da-fA-F]{4})|U(?![\da-fA-F]{8}))/.test(raw.replaceAll('\\\\', ''))) {
    return unsupportedToml();
  }
  try {
    const token = parseTomlStringToken(raw);
    if (!token || token.nextIndex !== raw.length || /[\uD800-\uDFFF]/u.test(token.value)) return unsupportedToml();
    return token.value;
  } catch {
    return unsupportedToml();
  }
}

/** @param {string} raw */
function codexKey(raw) {
  return raw && /^[A-Za-z0-9_-]+$/.test(raw) ? raw : codexString(raw);
}

/** @param {CodexToken[]} tokens */
function codexKeyPath(tokens) {
  if (tokens.length % 2 !== 1) unsupportedToml();
  const keys = [];
  for (let i = 0; i < tokens.length; i += 2) {
    if (i && tokens[i - 1].raw !== '.') unsupportedToml();
    keys.push(codexKey(tokens[i].raw));
  }
  return keys;
}

/**
 * @param {string} source
 */
function inspectCodexToml(source) {
  let server = false;
  let envTable = false;
  let section = [];
  let serverEnd = -1;
  let envEnd = -1;
  let inlineStart = -1;
  let command = '';
  /** @type {string[]} */
  const args = [];
  const env = new Map();
  const fields = new Set();
  /** @type {Map<string, CodexToken[]>} */
  const launch = new Map();
  /** @type {Map<string, CodexToken[]>} */
  const managed = new Map();
  /** @type {{ name: string; comma?: CodexToken }[]} */
  const inlinePairs = [];
  const snippets = [];
  let snippetStart = -1;

  /** @param {string} key @param {CodexToken[]} tokens */
  function addEnv(key, tokens) {
    if (env.has(key)) unsupportedToml();
    env.set(key, codexString(tokens.at(-1)?.raw || ''));
    if (PAPERQUAY_MANAGED_ENV_KEYS.includes(key)) managed.set(key, tokens);
  }

  for (const { tokens, end } of codexStatements(source)) {
    const first = tokens[0];
    if (first.raw === '[') {
      if (snippetStart >= 0) snippets.push(source.slice(snippetStart, first.start));
      if (source.slice(first.start, tokens[tokens.length - 1].end).includes('\n')) unsupportedToml();
      const array = tokens[1]?.raw === '[';
      if (tokens.at(-1)?.raw !== ']' || (array && tokens.at(-2)?.raw !== ']')) unsupportedToml();
      const parts = codexKeyPath(tokens.slice(array ? 2 : 1, array ? -2 : -1));
      section = parts;
      const target = parts[0] === 'mcp_servers' && parts[1] === 'paperquay';
      server = target && parts.length === 2;
      envTable = target && parts[2] === 'env';
      if (target && (parts[2] === 'command' || parts[2] === 'args')) unsupportedToml();
      if (server) {
        if (array || serverEnd >= 0) unsupportedToml();
        serverEnd = end;
      }
      if (envTable) {
        if (array || parts.length !== 3 || envEnd >= 0 || inlineStart >= 0 || env.size) unsupportedToml();
        envEnd = end;
      }
      snippetStart = server || envTable ? first.start : -1;
      continue;
    }
    const eq = tokens.findIndex((token) => token.raw === '=');
    if (eq < 1 || eq === tokens.length - 1) unsupportedToml();
    const keys = codexKeyPath(tokens.slice(0, eq));
    if (!server && !envTable) {
      // An implicit table cannot safely be redefined using a new header.
      const path = section.concat(keys);
      if (section.length < 2 && path[0] === 'mcp_servers' && (path.length === 1 || path[1] === 'paperquay')) unsupportedToml();
      continue;
    }
    const value = tokens.slice(eq + 1);
    const key = keys[0];
    if (envTable) {
      if (keys.length !== 1 || value.length !== 1) unsupportedToml();
      addEnv(key, tokens);
      continue;
    }
    const field = JSON.stringify(keys);
    if (fields.has(field)) unsupportedToml();
    fields.add(field);
    if (key === 'command' || key === 'args') {
      if (keys.length !== 1) unsupportedToml();
      launch.set(key, value);
      if (key === 'command') {
        if (value.length !== 1) unsupportedToml();
        command = codexString(value[0].raw);
      } else {
        if (value[0].raw !== '[' || value.at(-1)?.raw !== ']') unsupportedToml();
        for (let i = 1; i < value.length - 1; i += 2) {
          args.push(codexString(value[i].raw));
          if (i + 1 < value.length - 1 && value[i + 1].raw !== ',') unsupportedToml();
        }
      }
    } else if (key === 'env') {
      if (inlineStart >= 0 || envEnd >= 0) unsupportedToml();
      if (keys.length === 2 && value.length === 1) {
        addEnv(keys[1], tokens);
        continue;
      }
      if (keys.length !== 1 || env.size || value[0].raw !== '{' || value.at(-1)?.raw !== '}') unsupportedToml();
      inlineStart = value[0].end;
      for (let i = 1; i < value.length - 1; i += 4) {
        if (value[i + 1]?.raw !== '=' || i + 2 >= value.length - 1) unsupportedToml();
        const comma = value[i + 3];
        if (i + 3 < value.length - 1 && comma.raw !== ',') unsupportedToml();
        const name = codexKey(value[i].raw);
        addEnv(name, value.slice(i, i + 3));
        inlinePairs.push({ name, comma: comma.raw === ',' ? comma : undefined });
      }
    }
  }
  if (snippetStart >= 0) snippets.push(source.slice(snippetStart));
  const entry = serverEnd < 0 && envEnd < 0 ? null : {
    format: /** @type {const} */ ('codex-toml'), command, args, env: Object.fromEntries(env), description: null,
  };
  return { entry, serverEnd, envEnd, inlineStart, launch, managed, inlinePairs, snippet: snippets.join('').trim() };
}

/**
 * @param {string} tomlText
 * @returns {ParsedMcpConfigEntry | null}
 */
function parseCodexPaperQuayEntry(tomlText) {
  return inspectCodexToml(tomlText).entry;
}

/**
 * Normalize an env object from parsed JSON into `Record<string, string>`.
 * @param {unknown} rawEnv
 * @returns {Record<string, string>}
 */
function normalizeEnvRecord(rawEnv) {
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return {};
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (value !== undefined && value !== null) {
      out[key] = String(value);
    }
  }
  return out;
}

/**
 * Read a PaperQuay entry from a JSON or Codex TOML config file.
 * @param {string} configPath
 * @returns {ParsedMcpConfigEntry | null}
 */
function readPaperQuayConfigEntry(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return null;
  if (configPath.toLowerCase().endsWith('.toml')) {
    try {
      return parseCodexPaperQuayEntry(fs.readFileSync(configPath, 'utf8'));
    } catch {
      return null;
    }
  }
  const config = readJsonSafe(configPath);
  if (!config) return null;
  const promaEntry = config?.servers?.paperquay;
  if (promaEntry && typeof promaEntry === 'object' && !Array.isArray(promaEntry)) {
    return {
      format: 'proma-json',
      command: typeof promaEntry.command === 'string' ? promaEntry.command : '',
      args: Array.isArray(promaEntry.args) ? promaEntry.args.map(String) : [],
      env: normalizeEnvRecord(promaEntry.env),
      description: typeof promaEntry.description === 'string' ? promaEntry.description : null,
    };
  }
  const standardEntry = config?.mcpServers?.paperquay;
  if (standardEntry && typeof standardEntry === 'object' && !Array.isArray(standardEntry)) {
    return {
      format: 'mcpServers-json',
      command: typeof standardEntry.command === 'string' ? standardEntry.command : '',
      args: Array.isArray(standardEntry.args) ? standardEntry.args.map(String) : [],
      env: normalizeEnvRecord(standardEntry.env),
      description: typeof standardEntry.description === 'string' ? standardEntry.description : null,
    };
  }
  return null;
}

/**
 * Build standard Proma description string.
 * @param {{ version: string; toolCount: number }} options
 * @returns {string}
 */
function buildPromaDescription({ version, toolCount }) {
  return `PaperQuay ${version} 本地文献库、混合 RAG、图谱邻域、图表块、笔记、Zotero 同步、引用导出与精读上下文（${toolCount} 工具）`;
}

/**
 * Inspect a bundle directory's `bundle-manifest.json` against expected version,
 * tool names, hash, profiles, and runtime integrity.
 *
 * @param {{
 *   bundleDir: string;
 *   expectedVersion?: string;
 *   expectedToolNames?: readonly string[];
 *   expectedToolCount?: number;
 *   expectedProfiles?: Record<string, readonly string[]>;
 *   verifyFiles?: boolean;
 * }} options
 * @returns {{
 *   ok: boolean;
 *   manifest: Record<string, any> | null;
 *   schemaVersion: number | null;
 *   bundleVersion: string | null;
 *   toolCount: number | null;
 *   toolNamesHash: string | null;
 *   warnings: string[];
 *   problems: string[];
 * }}
 */
function inspectMcpBundleManifest({
  bundleDir,
  expectedVersion = '',
  expectedToolNames = undefined,
  expectedToolCount = undefined,
  expectedProfiles = undefined,
  verifyFiles = true,
}) {
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const problems = [];

  if (!bundleDir || !fs.existsSync(bundleDir)) {
    return {
      ok: false,
      manifest: null,
      schemaVersion: null,
      bundleVersion: null,
      toolCount: null,
      toolNamesHash: null,
      warnings,
      problems: [`bundle directory missing: ${bundleDir || '(empty)'}`],
    };
  }

  const manifestPath = path.join(bundleDir, 'bundle-manifest.json');
  const manifest = readJsonSafe(manifestPath);
  if (!manifest) {
    return {
      ok: false,
      manifest: null,
      schemaVersion: null,
      bundleVersion: null,
      toolCount: null,
      toolNamesHash: null,
      warnings,
      problems: [`missing or unreadable bundle-manifest.json in ${bundleDir}`],
    };
  }

  const schemaVersion = typeof manifest.schemaVersion === 'number' ? manifest.schemaVersion : null;
  const bundleVersion = typeof manifest.version === 'string' && manifest.version.trim()
    ? manifest.version.trim()
    : null;
  const toolCount = typeof manifest.toolCount === 'number' ? manifest.toolCount : null;
  const toolNamesHash = typeof manifest.toolNamesHash === 'string' && manifest.toolNamesHash.trim()
    ? manifest.toolNamesHash.trim()
    : null;

  if (schemaVersion !== 2) {
    warnings.push(`bundle manifest schemaVersion is ${String(manifest.schemaVersion)} (expected 2)`);
  }

  if (expectedVersion && bundleVersion && bundleVersion !== expectedVersion) {
    warnings.push(`bundle version v${bundleVersion} does not match expected v${expectedVersion}`);
  }

  const effectiveExpectedCount = Array.isArray(expectedToolNames)
    ? expectedToolNames.length
    : expectedToolCount;

  if (typeof effectiveExpectedCount === 'number' && toolCount !== null && toolCount !== effectiveExpectedCount) {
    problems.push(`manifest toolCount=${toolCount} does not match expected ${effectiveExpectedCount}`);
  }

  if (Array.isArray(expectedToolNames)) {
    const expectedHash = computeToolNamesHash(expectedToolNames);
    if (toolNamesHash && toolNamesHash !== expectedHash) {
      problems.push(`manifest toolNamesHash drift (${toolNamesHash.slice(0, 12)} vs expected ${expectedHash.slice(0, 12)})`);
    }
    if (Array.isArray(manifest.toolNames)) {
      const diff = diffToolNameSets(expectedToolNames, manifest.toolNames.map(String));
      if (!diff.inSync) {
        const parts = [];
        if (diff.missing.length > 0) parts.push(`missing: ${diff.missing.join(', ')}`);
        if (diff.extra.length > 0) parts.push(`extra: ${diff.extra.join(', ')}`);
        problems.push(`manifest toolNames drift (${parts.join('; ')})`);
      }
    }
  }

  if (manifest.profiles && typeof manifest.profiles === 'object' && !Array.isArray(manifest.profiles)) {
    const profileMap = /** @type {Record<string, any>} */ (manifest.profiles);
    for (const [profileName, profileInfo] of Object.entries(profileMap)) {
      if (!profileInfo || typeof profileInfo !== 'object') {
        problems.push(`manifest profile "${profileName}" is invalid`);
        continue;
      }
      const expectedProfileTools = expectedProfiles?.[profileName]
        ?? (profileName === 'full' ? expectedToolNames : undefined);
      if (Array.isArray(profileInfo.toolNames)) {
        const actualProfileNames = profileInfo.toolNames.map(String);
        const computedProfileHash = computeToolNamesHash(actualProfileNames);
        const declaredHash = typeof profileInfo.toolNamesHash === 'string'
          ? profileInfo.toolNamesHash
          : (typeof profileInfo.sha256 === 'string' ? profileInfo.sha256 : '');
        if (declaredHash && declaredHash !== computedProfileHash) {
          problems.push(`manifest profile "${profileName}" hash does not match its toolNames`);
        }
        if (typeof profileInfo.toolCount === 'number' && profileInfo.toolCount !== actualProfileNames.length) {
          problems.push(`manifest profile "${profileName}" toolCount=${profileInfo.toolCount} does not match toolNames.length=${actualProfileNames.length}`);
        }
        if (Array.isArray(expectedProfileTools)) {
          const diff = diffToolNameSets(expectedProfileTools, actualProfileNames);
          if (!diff.inSync) {
            const parts = [];
            if (diff.missing.length > 0) parts.push(`missing: ${diff.missing.join(', ')}`);
            if (diff.extra.length > 0) parts.push(`extra: ${diff.extra.join(', ')}`);
            problems.push(`manifest profile "${profileName}" tool set drift (${parts.join('; ')})`);
          }
        }
      }
    }
  }

  if (verifyFiles && schemaVersion === 2) {
    const integrityProblems = verifyInstalledMcpBundle({ bundleDir });
    for (const item of integrityProblems) {
      if (!problems.includes(item)) problems.push(item);
    }
  }

  return {
    ok: problems.length === 0 && warnings.length === 0,
    manifest,
    schemaVersion,
    bundleVersion,
    toolCount,
    toolNamesHash,
    warnings,
    problems,
  };
}

/**
 * Discover candidate external Agent MCP configuration files on this machine.
 * Covers Antigravity, Claude Code, Claude Desktop, Codex, Cursor, and Proma workspaces.
 *
 * @param {{
 *   homeDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   repoRoot?: string;
 *   includeWorkspaceMcp?: boolean;
 * }} [options]
 * @returns {Array<{ id: string; clientType: McpClientType; label: string; filePath: string; format: McpConfigFormat; detectDirs?: string[] }>}
 */
function discoverExternalClientConfigPaths({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
  repoRoot = '',
  includeWorkspaceMcp = false,
} = {}) {
  const appDataDir = typeof env?.APPDATA === 'string' && env.APPDATA.trim()
    ? env.APPDATA.trim()
    : path.join(homeDir, 'AppData', 'Roaming');

  const claudeDesktop = platform === 'win32'
    ? path.join(appDataDir, 'Claude', 'claude_desktop_config.json')
    : platform === 'darwin'
      ? path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json');

  /** @type {Array<{ id: string; clientType: McpClientType; label: string; filePath: string; format: McpConfigFormat; detectDirs?: string[] }>} */
  const candidates = [];

  if (includeWorkspaceMcp && repoRoot) {
    candidates.push({
      id: 'workspace-mcp',
      clientType: 'workspace',
      label: 'Workspace MCP',
      filePath: path.resolve(repoRoot, '..', 'mcp.json'),
      format: 'mcpServers-json',
    });
  }

  candidates.push(
    {
      id: 'antigravity',
      clientType: 'antigravity',
      label: 'Antigravity',
      filePath: path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      format: 'mcpServers-json',
      detectDirs: [path.join(homeDir, '.gemini', 'config')],
    },
    {
      id: 'claude-code',
      clientType: 'claude-code',
      label: 'Claude Code',
      filePath: path.join(homeDir, '.claude.json'),
      format: 'mcpServers-json',
      detectDirs: [path.join(homeDir, '.claude')],
    },
    {
      id: 'claude-desktop',
      clientType: 'claude-desktop',
      label: 'Claude Desktop',
      filePath: claudeDesktop,
      format: 'mcpServers-json',
      detectDirs: [path.dirname(claudeDesktop)],
    },
    {
      id: 'codex',
      clientType: 'codex',
      label: 'Codex',
      filePath: path.join(homeDir, '.codex', 'config.toml'),
      format: 'codex-toml',
      detectDirs: [path.join(homeDir, '.codex')],
    },
    {
      id: 'cursor',
      clientType: 'cursor',
      label: 'Cursor',
      filePath: path.join(homeDir, '.cursor', 'mcp.json'),
      format: 'mcpServers-json',
      detectDirs: [path.join(homeDir, '.cursor')],
    },
  );

  // Discover Proma agent workspaces (~/.proma/agent-workspaces/*/mcp.json)
  const promaRoot = path.join(homeDir, '.proma', 'agent-workspaces');
  if (isExistingDir(promaRoot)) {
    try {
      const entries = fs.readdirSync(promaRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => compareCodepoint(a.name, b.name));
      for (const entry of entries) {
        const wsDir = path.join(promaRoot, entry.name);
        const wsConfigPath = path.join(wsDir, 'mcp.json');
        candidates.push({
          id: `proma:${entry.name}`,
          clientType: 'proma',
          label: `Proma (${entry.name})`,
          filePath: wsConfigPath,
          format: 'proma-json',
          detectDirs: [wsDir],
        });
      }
    } catch {
      // Ignore unreadable Proma workspace directory.
    }
  }

  return candidates;
}

/**
 * Determine whether a discovered external client appears installed on disk
 * (its config file or client config directory exists) even if it does not yet
 * contain a `paperquay` MCP entry.
 * @param {{ clientType: McpClientType; filePath: string; detectDirs?: string[] }} candidate
 * @returns {boolean}
 */
function isExternalClientInstalledOnDisk(candidate) {
  if (candidate.clientType === 'workspace') return false;
  if (isExistingFile(candidate.filePath)) return true;
  if (Array.isArray(candidate.detectDirs)) {
    return candidate.detectDirs.some((dir) => isExistingDir(dir));
  }
  return false;
}

/**
 * Normalize path for case-insensitive comparison on Windows.
 * @param {string} targetPath
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
function normalizeComparablePath(targetPath, platform = process.platform) {
  const resolved = path.resolve(targetPath);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Inspect a single parsed external MCP client entry for health & drift.
 *
 * @param {{
 *   id?: string;
 *   clientType?: McpClientType;
 *   label: string;
 *   configPath: string;
 *   entry: ParsedMcpConfigEntry;
 *   expectedVersion?: string;
 *   expectedToolCount?: number;
 *   expectedToolNames?: readonly string[];
 *   expectedToolNamesHash?: string;
 *   expectedEntry?: string;
 *   expectedCommand?: string;
 *   expectedParallelWrite?: boolean;
 *   expectedLaunchMode?: 'standard' | 'env-free';
 *   expectedEnvFreeLauncherPath?: string;
 *   platform?: NodeJS.Platform;
 * }} options
 * @returns {DetectedMcpClient}
 */
function diagnoseMcpClientEntry({
  id = '',
  clientType = 'custom',
  label,
  configPath,
  entry,
  expectedVersion = '',
  expectedToolCount = undefined,
  expectedToolNames = undefined,
  expectedToolNamesHash = '',
  expectedEntry = '',
  expectedCommand = '',
  expectedParallelWrite = undefined,
  expectedLaunchMode = undefined,
  expectedEnvFreeLauncherPath = '',
  platform = process.platform,
}) {
  /** @type {string[]} */
  const issues = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const notes = [];
  let hasHardFailure = false;

  const command = String(entry.command || '');
  const commandBase = path.basename(command).toLowerCase();
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const env = normalizeEnvRecord(entry.env);
  const commandIsCmd = commandBase === 'cmd.exe' || commandBase === 'cmd';
  const commandIsNode = commandBase === 'node' || commandBase === 'node.exe';
  const cmdIndex = args.findIndex((arg) => /^\/c$/i.test(arg));
  const cmdScript = cmdIndex >= 0 ? args[cmdIndex + 1] : '';
  const directLauncherScript = /paperquay-mcp\.(cmd|sh)$/i.test(command) ? command : '';
  const entryScript = commandIsCmd && cmdScript
    ? cmdScript
    : (directLauncherScript || (typeof args[0] === 'string' ? args[0] : ''));
  const launcherScript = directLauncherScript || (commandIsCmd && cmdScript
    ? cmdScript
    : /paperquay-mcp\.(cmd|sh)$/i.test(entryScript)
      ? entryScript
      : '');
  const envFreeLauncher = Boolean(
    (/paperquay-mcp\.cmd$/i.test(launcherScript) && commandIsCmd && cmdIndex >= 0)
      || /paperquay-mcp\.(cmd|sh)$/i.test(entryScript)
      || Boolean(directLauncherScript),
  );

  let stalePath = false;

  if (command && path.isAbsolute(command) && !isExistingFile(command) && !commandIsCmd && command !== entryScript) {
    warnings.push(`command missing: ${command}`);
    stalePath = true;
  }

  if (!entryScript) {
    warnings.push('args[0] entry script is missing');
    stalePath = true;
  } else if (!isExistingFile(entryScript)) {
    if (envFreeLauncher) {
      issues.push(`launcher missing: ${entryScript}`);
      hasHardFailure = true;
    } else {
      warnings.push(`entry missing: ${entryScript}`);
    }
    stalePath = true;
  } else if (envFreeLauncher) {
    let launcherBody = '';
    try { launcherBody = fs.readFileSync(entryScript, 'utf8'); } catch {}
    const launcherDir = path.dirname(path.resolve(entryScript));
    if (/paperquay-mcp\.cmd$/i.test(entryScript) && /PaperQuay\.exe/i.test(launcherBody)) {
      const companionExe = path.resolve(launcherDir, '..', '..', 'PaperQuay.exe');
      if (!isExistingFile(companionExe)) {
        issues.push(`launcher companion executable missing: ${companionExe}`);
        hasHardFailure = true;
        stalePath = true;
      }
    } else if (/paperquay-mcp\.sh$/i.test(entryScript) && /(?:MacOS\/PaperQuay|paperquay)/i.test(launcherBody)) {
      const companionCandidates = [
        path.resolve(launcherDir, '..', '..', 'MacOS', 'PaperQuay'),
        path.resolve(launcherDir, '..', '..', 'paperquay'),
        path.resolve(launcherDir, '..', '..', 'PaperQuay'),
      ];
      if (!companionCandidates.some((candidate) => isExistingFile(candidate))) {
        issues.push(`launcher companion executable missing relative to ${launcherDir}`);
        hasHardFailure = true;
        stalePath = true;
      }
    }
  }

  if (commandIsCmd && cmdIndex < 0) warnings.push('cmd.exe launcher is missing /c');
  if (commandIsCmd && cmdIndex >= 0 && !cmdScript) warnings.push('cmd.exe launcher is missing its .cmd path');
  if (commandIsNode && command === 'node') {
    notes.push('hint: use an absolute Node.js >= 22.13 path to avoid fnm/nvm PATH drift');
  }
  if (/paperquay-mcp\.cmd$/i.test(entryScript) && !commandIsCmd) {
    notes.push('env-free Windows launcher (cmd.exe /d /c avoids Node 22/24 spawn EINVAL with shell:false)');
  } else if (/paperquay-mcp\.cmd$/i.test(entryScript)) {
    notes.push('env-free Windows launcher');
  }
  if (/paperquay-mcp\.sh$/i.test(entryScript)) notes.push('env-free Unix launcher');

  if (entryScript && /\/tmp\/\.mount_/i.test(entryScript)) {
    warnings.push('entry points into temporary AppImage mount (/tmp/.mount_*)');
    stalePath = true;
  }

  if (expectedEntry && entryScript && !envFreeLauncher) {
    if (normalizeComparablePath(entryScript, platform) !== normalizeComparablePath(expectedEntry, platform)) {
      warnings.push(`entry path differs from current installation (${entryScript})`);
      stalePath = true;
    }
  }
  if (expectedEnvFreeLauncherPath && entryScript && envFreeLauncher) {
    if (normalizeComparablePath(entryScript, platform) !== normalizeComparablePath(expectedEnvFreeLauncherPath, platform)) {
      warnings.push(`env-free launcher path differs from current installation (${entryScript})`);
      stalePath = true;
    }
  }
  if (expectedCommand && command && !envFreeLauncher && !commandIsCmd && !commandIsNode) {
    if (normalizeComparablePath(command, platform) !== normalizeComparablePath(expectedCommand, platform)) {
      warnings.push(`command points to a different installation (${command})`);
      stalePath = true;
    }
  }

  const serverScript = args.find((arg) => /(?:^|[\\/])server\.cjs$/i.test(arg)) || '';
  const launcherBundleDir = launcherScript && isExistingFile(path.join(path.dirname(launcherScript), 'bundle-manifest.json'))
    ? path.dirname(launcherScript)
    : '';
  const isInstalledBundle = Boolean(serverScript)
    || /paperquay-mcp[\\/]+server\.cjs$/i.test(entryScript)
    || Boolean(launcherBundleDir);
  const bundleDir = isInstalledBundle ? (path.dirname(serverScript || entryScript) || launcherBundleDir) : '';

  const hasRunAsNode = String(env.ELECTRON_RUN_AS_NODE || '') === '1';
  const hasParallelWrite = String(env.PAPERQUAY_MCP_ALLOW_PARALLEL || '') === '1';

  /** @type {string | null} */
  let installedVersion = null;
  /** @type {number | null} */
  let installedToolCount = null;
  /** @type {string | null} */
  let installedToolNamesHash = null;
  /** @type {number | null} */
  let schemaVersion = null;

  if (isInstalledBundle) {
    if (!envFreeLauncher && !hasRunAsNode && !commandIsNode) {
      warnings.push('installed bundle entry is missing ELECTRON_RUN_AS_NODE=1');
    }
    const manifestPath = path.join(bundleDir || path.dirname(entryScript), 'bundle-manifest.json');
    const manifest = readJsonSafe(manifestPath);
    if (manifest) {
      schemaVersion = typeof manifest.schemaVersion === 'number' ? manifest.schemaVersion : null;
      installedVersion = typeof manifest.version === 'string' ? manifest.version : null;
      installedToolCount = typeof manifest.toolCount === 'number' ? manifest.toolCount : null;
      installedToolNamesHash = typeof manifest.toolNamesHash === 'string' ? manifest.toolNamesHash : null;

      if (installedVersion) {
        notes.push(`installed bundle v${installedVersion}/${installedToolCount ?? '?'} tools`);
      }
      if (schemaVersion !== 2) {
        warnings.push(`bundle manifest schemaVersion is ${String(manifest.schemaVersion)} (expected 2)`);
      }
      if (expectedVersion && installedVersion && installedVersion !== expectedVersion) {
        warnings.push(`installed bundle version lags behind repo (installed v${installedVersion} vs repo v${expectedVersion})`);
      }
      if (Array.isArray(expectedToolNames)) {
        if (installedToolCount !== null && installedToolCount !== expectedToolNames.length) {
          warnings.push(`installed bundle toolCount=${installedToolCount} (expected ${expectedToolNames.length})`);
        }
        const computedExpectedHash = expectedToolNamesHash || computeToolNamesHash(expectedToolNames);
        if (installedToolNamesHash && installedToolNamesHash !== computedExpectedHash) {
          warnings.push('installed bundle toolNamesHash drift');
        }
        if (Array.isArray(manifest.toolNames)) {
          const diff = diffToolNameSets(expectedToolNames, manifest.toolNames.map(String));
          if (!diff.inSync) {
            const parts = [];
            if (diff.missing.length > 0) parts.push(`missing: ${diff.missing.join(', ')}`);
            if (diff.extra.length > 0) parts.push(`extra: ${diff.extra.join(', ')}`);
            warnings.push(`installed bundle toolNames drift (${parts.join('; ')})`);
          }
        }
      } else if (expectedToolNamesHash && installedToolNamesHash && installedToolNamesHash !== expectedToolNamesHash) {
        warnings.push('installed bundle toolNamesHash drift');
      }
      if (schemaVersion === 2 && bundleDir) {
        const integrityProblems = verifyInstalledMcpBundle({ bundleDir });
        if (integrityProblems.length > 0) {
          issues.push(`bundle integrity corruption: ${integrityProblems.join(', ')}`);
          hasHardFailure = true;
        }
      }
    }
  } else if (entryScript && !envFreeLauncher) {
    notes.push('source entry');
  }

  let descriptionStale = false;
  if (typeof entry.description === 'string') {
    const hasVersion = !expectedVersion || entry.description.includes(expectedVersion);
    const hasToolCount = typeof expectedToolCount !== 'number' || entry.description.includes(String(expectedToolCount));
    if (!hasVersion || !hasToolCount) {
      descriptionStale = true;
      warnings.push(
        `description stale (expected ${expectedVersion} / ${expectedToolCount} tools; run npm run mcp:sync-config)`,
      );
    }
  }

  const effectiveEnvFree = envFreeLauncher || (expectedLaunchMode === 'env-free' && commandIsNode && !isInstalledBundle);

  if (typeof expectedParallelWrite === 'boolean') {
    if (expectedParallelWrite === false && hasParallelWrite) {
      warnings.push('PAPERQUAY_MCP_ALLOW_PARALLEL=1 is set while desktop setting is disabled');
    } else if (expectedParallelWrite === true && !hasParallelWrite && !effectiveEnvFree) {
      warnings.push('missing PAPERQUAY_MCP_ALLOW_PARALLEL=1');
    }
  }

  const health = hasHardFailure || issues.length > 0
    ? 'error'
    : warnings.length > 0
      ? 'warning'
      : 'healthy';
  /** @type {'healthy' | 'needs-sync' | 'error'} */
  const status = health === 'error' ? 'error' : health === 'warning' ? 'needs-sync' : 'healthy';

  return {
    id: id || `${clientType}:${configPath}`,
    clientType,
    label,
    configPath,
    format: entry.format,
    exists: true,
    configured: true,
    status,
    envFree: envFreeLauncher,
    command,
    args,
    env,
    entryScript,
    bundleDir,
    installedVersion,
    installedToolCount,
    installedToolNamesHash,
    schemaVersion,
    hasRunAsNode,
    hasParallelWrite,
    descriptionStale,
    stalePath,
    health,
    needsSync: health !== 'healthy',
    issues,
    warnings,
    notes,
  };
}

/**
 * Detect and diagnose external MCP clients on this machine.
 * By default returns configured clients only; pass `includeUnconfigured: true`
 * to also surface installed-but-unconfigured clients with `status: 'not-configured'`.
 *
 * @param {{
 *   homeDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   repoRoot?: string;
 *   includeWorkspaceMcp?: boolean;
 *   includeUnconfigured?: boolean;
 *   expectedVersion?: string;
 *   expectedToolCount?: number;
 *   expectedToolNames?: readonly string[];
 *   expectedToolNamesHash?: string;
 *   expectedEntry?: string;
 *   expectedCommand?: string;
 *   expectedParallelWrite?: boolean;
 *   expectedLaunchMode?: 'standard' | 'env-free';
 *   expectedEnvFreeLauncherPath?: string;
 * }} [options]
 * @returns {DetectedMcpClient[]}
 */
function detectExternalMcpClients(options = {}) {
  const candidates = discoverExternalClientConfigPaths({
    homeDir: options.homeDir,
    env: options.env,
    platform: options.platform,
    repoRoot: options.repoRoot,
    includeWorkspaceMcp: options.includeWorkspaceMcp,
  });

  const includeUnconfigured = options.includeUnconfigured === true;
  /** @type {DetectedMcpClient[]} */
  const detected = [];
  const seenPaths = new Set();

  for (const candidate of candidates) {
    const key = normalizeComparablePath(candidate.filePath, options.platform);
    if (seenPaths.has(key)) continue;
    const entry = readPaperQuayConfigEntry(candidate.filePath);
    if (!entry) {
      if (includeUnconfigured && isExternalClientInstalledOnDisk(candidate)) {
        seenPaths.add(key);
        detected.push({
          id: candidate.id,
          clientType: candidate.clientType,
          label: candidate.label,
          configPath: candidate.filePath,
          format: candidate.format,
          exists: isExistingFile(candidate.filePath),
          configured: false,
          status: 'not-configured',
          envFree: false,
          command: '',
          args: [],
          env: {},
          entryScript: '',
          bundleDir: '',
          installedVersion: null,
          installedToolCount: null,
          installedToolNamesHash: null,
          schemaVersion: null,
          hasRunAsNode: false,
          hasParallelWrite: false,
          descriptionStale: false,
          stalePath: false,
          health: 'not-configured',
          needsSync: false,
          issues: [],
          warnings: [],
          notes: ['Installed client detected on disk without a paperquay MCP entry'],
        });
      }
      continue;
    }
    seenPaths.add(key);
    detected.push(
      diagnoseMcpClientEntry({
        id: candidate.id,
        clientType: candidate.clientType,
        label: candidate.label,
        configPath: candidate.filePath,
        entry,
        expectedVersion: options.expectedVersion,
        expectedToolCount: options.expectedToolCount,
        expectedToolNames: options.expectedToolNames,
        expectedToolNamesHash: options.expectedToolNamesHash,
        expectedEntry: options.expectedEntry,
        expectedCommand: options.expectedCommand,
        expectedParallelWrite: options.expectedParallelWrite,
        expectedLaunchMode: options.expectedLaunchMode,
        expectedEnvFreeLauncherPath: options.expectedEnvFreeLauncherPath,
        platform: options.platform,
      }),
    );
  }

  return detected;
}

/**
 * Inspect `pq` CLI availability and PATH registration without spawning slow subshells.
 *
 * @param {{
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   execPath?: string;
 *   dataDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 * }} [options]
 */
function inspectCliStatus({
  isPackaged = false,
  resourcesPath = '',
  appPath = '',
  execPath = '',
  dataDir = '',
  env = process.env,
  platform = process.platform,
} = {}) {
  const packagedCliEntry = resourcesPath ? path.join(resourcesPath, 'paperquay-mcp', 'cli.cjs') : '';
  const runtimeCliEntry = dataDir ? path.join(dataDir, 'mcp-runtime', 'cli.cjs') : '';
  const sourceCliEntry = appPath ? path.join(appPath, 'bin', 'paperquay-cli.cjs') : '';

  const entry = isPackaged
    ? (isExistingFile(runtimeCliEntry) ? runtimeCliEntry : packagedCliEntry)
    : (isExistingFile(sourceCliEntry) ? sourceCliEntry : packagedCliEntry);
  const installed = Boolean(entry && isExistingFile(entry));

  const wrapperName = platform === 'win32' ? 'pq.cmd' : 'pq';
  const appInstallDir = execPath ? path.dirname(execPath) : '';
  const wrapperCandidates = [
    ...(appInstallDir ? [path.join(appInstallDir, wrapperName)] : []),
    ...(resourcesPath ? [path.join(resourcesPath, 'paperquay-mcp', wrapperName)] : []),
    ...(dataDir ? [path.join(dataDir, 'mcp-runtime', wrapperName)] : []),
  ];
  const wrapperPath = wrapperCandidates.find((candidate) => isExistingFile(candidate)) || wrapperCandidates[0] || '';
  const wrapperExists = Boolean(wrapperPath && isExistingFile(wrapperPath));

  const rawPath = String(env?.PATH || env?.Path || '');
  const pathEntries = rawPath.split(path.delimiter).map((item) => item.trim()).filter(Boolean);
  const probeNames = platform === 'win32' ? ['pq.cmd', 'pq.exe', 'pq.bat'] : ['pq'];
  let onPath = false;
  let resolvedPathCommand = '';
  for (const dir of pathEntries) {
    for (const binName of probeNames) {
      const candidate = path.join(dir, binName);
      if (isExistingFile(candidate)) {
        onPath = true;
        resolvedPathCommand = candidate;
        break;
      }
    }
    if (onPath) break;
  }

  return {
    installed,
    available: installed,
    entry,
    wrapperPath,
    wrapperExists,
    onPath,
    resolvedPathCommand,
    pathCandidate: wrapperPath ? path.dirname(wrapperPath) : '',
  };
}

const CLI_CMD_SHIM_MARKER = ':: paperquay-managed-shim';
const CLI_POSIX_SHIM_MARKER = '# paperquay-managed-shim';

/**
 * Read a small UTF-8 prefix of a file if it appears to be text (no NUL bytes).
 * Avoids loading large native binaries into memory when scanning PATH.
 * @param {string} filePath
 * @returns {string | null}
 */
function readSmallTextPrefix(filePath) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 256 * 1024) return null;
    const len = Math.min(stat.size, 8192);
    const buf = Buffer.alloc(len);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, len, 0);
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) return null;
    return slice.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Extract target path referenced by a PaperQuay managed shim, if any.
 * @param {string | null} text
 * @returns {string}
 */
function extractManagedShimTarget(text) {
  if (!text) return '';
  const cmdTarget = text.match(/set\s+"PQ_TARGET=([^"]+)"/i);
  if (cmdTarget?.[1]) return cmdTarget[1].trim();
  const cmdCli = text.match(/set\s+"PQ_CLI=([^"]+)"/i);
  if (cmdCli?.[1]) return cmdCli[1].trim();
  const posixTarget = text.match(/^PQ_TARGET='([^']+)'/m);
  if (posixTarget?.[1]) return posixTarget[1].replace(/'\\''/g, "'").trim();
  const posixCli = text.match(/^PQ_CLI='([^']+)'/m);
  if (posixCli?.[1]) return posixCli[1].replace(/'\\''/g, "'").trim();
  return '';
}

/**
 * Read raw PATH string from an env map (case-insensitive for Windows `Path` / `PATH`).
 * @param {Record<string, string | undefined> | undefined} env
 * @returns {string}
 */
function readPathEnvValue(env) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env.PATH === 'string') return env.PATH;
  if (typeof env.Path === 'string') return env.Path;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof value === 'string') {
      return value;
    }
  }
  return '';
}

/**
 * Extract a semver version token (e.g. `0.14.3`) from `--version` stdout.
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
function parseSemverToken(raw) {
  if (typeof raw !== 'string') return null;
  const match = raw.match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

/**
 * @typedef {{
 *   path: string;
 *   dir: string;
 *   name: string;
 *   ext: string;
 *   pathIndex: number;
 *   isExtensionless: boolean;
 *   isManagedShim: boolean;
 *   isPaperQuay: boolean;
 *   hasSiblingCmd: boolean;
 *   shimTarget: string;
 *   kind: 'paperquay-install' | 'managed-shim' | 'paperquay-wrapper' | 'extensionless-posix-shim' | 'third-party';
 * }} CliPathCandidate
 */

/**
 * @typedef {{
 *   code: 'SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM' | 'SHADOWED_BY_OTHER_PQ';
 *   path: string;
 *   dir: string;
 *   name: string;
 *   ext: string;
 *   isManagedShim: boolean;
 *   isPaperQuay: boolean;
 *   reason: string;
 *   suggestion: string;
 * }} CliPathShadower
 */

/**
 * @typedef {{
 *   code: 'SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM' | 'SHADOWED_BY_OTHER_PQ' | 'NOT_ON_PATH' | 'BUNDLE_STALE' | 'VERSION_DRIFT';
 *   severity: 'error' | 'warning';
 *   message: string;
 *   path?: string;
 *   dir?: string;
 *   suggestion?: string;
 * }} CliEnvironmentIssue
 */

/**
 * Full CLI environment & PATH shadowing diagnostic extending `inspectCliStatus`.
 * Scans all PATH directories for `pq`, `pq.cmd`, `pq.bat`, `pq.ps1`, and `pq.exe`,
 * detecting:
 * - `SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM` (e.g., `~/.local/bin/pq` without `pq.cmd` shadowing later `Programs\PaperQuay\pq.cmd` in pwsh 7)
 * - `SHADOWED_BY_OTHER_PQ`
 * - `NOT_ON_PATH`
 * - `BUNDLE_STALE`
 * - `VERSION_DRIFT`
 *
 * Keeps all fields from `inspectCliStatus` for full backwards compatibility.
 *
 * @param {{
 *   isPackaged?: boolean;
 *   resourcesPath?: string;
 *   appPath?: string;
 *   repoRoot?: string;
 *   execPath?: string;
 *   dataDir?: string;
 *   bundleDir?: string;
 *   env?: Record<string, string | undefined>;
 *   platform?: NodeJS.Platform;
 *   expectedVersion?: string;
 *   probeVersion?: boolean | ((commandPath: string) => string | null);
 * }} [options]
 */
function inspectCliEnvironment(options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const resourcesPath = options.resourcesPath || '';
  const appPath = options.appPath || options.repoRoot || '';
  const repoRoot = options.repoRoot || (isPackaged ? '' : appPath);
  const execPath = options.execPath || '';
  const dataDir = options.dataDir || '';
  const env = options.env || process.env;
  const platform = options.platform || process.platform;

  const baseStatus = inspectCliStatus({
    isPackaged,
    resourcesPath,
    appPath,
    execPath,
    dataDir,
    env,
    platform,
  });

  let expectedVersion = typeof options.expectedVersion === 'string' ? options.expectedVersion.trim() : '';
  if (!expectedVersion && appPath) {
    const pkg = readJsonSafe(path.join(appPath, 'package.json'));
    if (typeof pkg?.version === 'string') {
      expectedVersion = pkg.version.trim();
    }
  }

  const bundleDir = options.bundleDir
    ? path.resolve(options.bundleDir)
    : (isPackaged
      ? (resourcesPath ? path.join(resourcesPath, 'paperquay-mcp') : '')
      : (repoRoot ? path.join(repoRoot, 'packaging', 'mcp') : ''));

  const appInstallDir = execPath ? path.dirname(path.resolve(execPath)) : '';
  const wrapperDir = baseStatus.wrapperPath ? path.dirname(path.resolve(baseStatus.wrapperPath)) : '';
  const runtimeDir = dataDir ? path.join(path.resolve(dataDir), 'mcp-runtime') : '';
  const repoWrappersDir = repoRoot ? path.join(path.resolve(repoRoot), 'packaging', 'wrappers') : '';
  const repoBinDir = repoRoot ? path.join(path.resolve(repoRoot), 'bin') : '';

  const ownedDirSet = new Set(
    [appInstallDir, wrapperDir, bundleDir, runtimeDir, repoWrappersDir, repoBinDir]
      .filter(Boolean)
      .map((dir) => normalizeComparablePath(dir, platform)),
  );

  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const rawPath = readPathEnvValue(env);
  const rawPathEntries = rawPath.split(pathDelimiter).map((item) => item.trim()).filter(Boolean);
  /** @type {string[]} */
  const pathEntries = [];
  const seenDirs = new Set();
  for (const dir of rawPathEntries) {
    const key = normalizeComparablePath(dir, platform);
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    pathEntries.push(dir);
  }

  const scanNames = platform === 'win32'
    ? ['pq', 'pq.exe', 'pq.bat', 'pq.cmd', 'pq.ps1']
    : ['pq'];

  /** @type {CliPathCandidate[]} */
  const candidates = [];
  const dirsWithRunnableWin = new Set();

  for (let pathIndex = 0; pathIndex < pathEntries.length; pathIndex += 1) {
    const dir = pathEntries[pathIndex];
    if (!isExistingDir(dir)) continue;

    /** @type {string[]} */
    const foundNamesInDir = [];
    for (const fileName of scanNames) {
      const candidatePath = path.join(dir, fileName);
      if (isExistingFile(candidatePath)) {
        foundNamesInDir.push(fileName);
      }
    }
    if (foundNamesInDir.length === 0) continue;

    const dirKey = normalizeComparablePath(dir, platform);
    const hasSiblingCmd = foundNamesInDir.some((name) => {
      const lower = name.toLowerCase();
      return lower === 'pq.cmd' || lower === 'pq.bat' || lower === 'pq.exe';
    });
    if (platform === 'win32' && foundNamesInDir.some((name) => name.toLowerCase() !== 'pq')) {
      dirsWithRunnableWin.add(dirKey);
    }

    for (const fileName of foundNamesInDir) {
      const candidatePath = path.join(dir, fileName);
      const ext = path.extname(fileName).toLowerCase();
      const isExtensionless = ext === '';
      const prefix = ext === '.exe' ? null : readSmallTextPrefix(candidatePath);
      const isManagedShim = Boolean(
        prefix && (prefix.includes(CLI_CMD_SHIM_MARKER) || prefix.includes(CLI_POSIX_SHIM_MARKER)),
      );
      const referencesPaperQuay = Boolean(
        prefix && /paperquay-mcp|paperquay-cli\.cjs|PaperQuay\.exe|PAPERQUAY_DATA_DIR|paperquay-managed-shim/i.test(prefix),
      );
      const inOwnedDir = ownedDirSet.has(dirKey);
      const isPaperQuay = isManagedShim || inOwnedDir || referencesPaperQuay;
      const shimTarget = isManagedShim ? extractManagedShimTarget(prefix) : '';

      /** @type {CliPathCandidate['kind']} */
      let kind = 'third-party';
      if (isManagedShim) {
        kind = 'managed-shim';
      } else if (inOwnedDir) {
        kind = 'paperquay-install';
      } else if (referencesPaperQuay) {
        kind = 'paperquay-wrapper';
      } else if (platform === 'win32' && isExtensionless) {
        kind = 'extensionless-posix-shim';
      }

      candidates.push({
        path: candidatePath,
        dir,
        name: fileName,
        ext,
        pathIndex,
        isExtensionless,
        isManagedShim,
        isPaperQuay,
        hasSiblingCmd,
        shimTarget,
        kind,
      });
    }
  }

  /** @type {CliPathShadower[]} */
  const shadowers = [];
  /** @type {CliEnvironmentIssue[]} */
  const issues = [];
  /** @type {string[]} */
  const repairableShimDirs = [];
  const pushRepairDir = (dir) => {
    if (!dir) return;
    const key = normalizeComparablePath(dir, platform);
    if (!repairableShimDirs.some((existing) => normalizeComparablePath(existing, platform) === key)) {
      repairableShimDirs.push(dir);
    }
  };

  /** @type {CliPathCandidate | null} */
  let primaryCandidate = null;

  if (platform === 'win32') {
    const runnableOrder = ['.exe', '.bat', '.cmd', '.ps1'];
    const runnableCandidates = candidates.filter((item) => runnableOrder.includes(item.ext));
    primaryCandidate = runnableCandidates[0] || null;

    // Detect extensionless POSIX `pq` shims (e.g. ~/.local/bin/pq) without a paired pq.cmd
    // that precede PaperQuay's pq.cmd (or exist with no runnable Windows pq at all).
    for (const candidate of candidates) {
      if (!candidate.isExtensionless) continue;
      const dirKey = normalizeComparablePath(candidate.dir, platform);
      if (dirsWithRunnableWin.has(dirKey)) continue;
      if (primaryCandidate && candidate.pathIndex > primaryCandidate.pathIndex) continue;

      const reason = primaryCandidate
        ? `Extensionless POSIX shim "${candidate.path}" precedes "${primaryCandidate.path}" without a paired pq.cmd in "${candidate.dir}", which shadows pq in PowerShell / pwsh 7.`
        : `Extensionless POSIX shim "${candidate.path}" has no paired pq.cmd in "${candidate.dir}", so Windows shells cannot execute pq reliably.`;
      const suggestion = `Install paired pq.cmd + pq shims in "${candidate.dir}" (run "pq setup shim --fix" or use PaperQuay Settings).`;

      shadowers.push({
        code: 'SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM',
        path: candidate.path,
        dir: candidate.dir,
        name: candidate.name,
        ext: candidate.ext,
        isManagedShim: candidate.isManagedShim,
        isPaperQuay: candidate.isPaperQuay,
        reason,
        suggestion,
      });
      issues.push({
        code: 'SHADOWED_BY_EXTENSIONLESS_POSIX_SHIM',
        severity: 'error',
        message: reason,
        path: candidate.path,
        dir: candidate.dir,
        suggestion,
      });
      if (candidate.isManagedShim || candidate.isPaperQuay) {
        pushRepairDir(candidate.dir);
      }
    }

    if (primaryCandidate) {
      if (!primaryCandidate.isPaperQuay) {
        const reason = `"${primaryCandidate.path}" shadows PaperQuay CLI on PATH (non-PaperQuay binary takes precedence).`;
        const suggestion = 'Reorder your HKCU PATH so PaperQuay comes earlier or remove/rename the conflicting pq binary.';
        shadowers.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          name: primaryCandidate.name,
          ext: primaryCandidate.ext,
          isManagedShim: false,
          isPaperQuay: false,
          reason,
          suggestion,
        });
        issues.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          severity: 'error',
          message: reason,
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          suggestion,
        });
      } else if (primaryCandidate.isManagedShim && primaryCandidate.shimTarget && !isExistingFile(primaryCandidate.shimTarget)) {
        const reason = `Managed shim "${primaryCandidate.path}" points to missing target "${primaryCandidate.shimTarget}".`;
        const suggestion = `Repair the paired shims in "${primaryCandidate.dir}" via "pq setup shim --fix" or PaperQuay Settings.`;
        shadowers.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          name: primaryCandidate.name,
          ext: primaryCandidate.ext,
          isManagedShim: true,
          isPaperQuay: true,
          reason,
          suggestion,
        });
        issues.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          severity: 'warning',
          message: reason,
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          suggestion,
        });
        pushRepairDir(primaryCandidate.dir);
      } else if (
        isPackaged
        && baseStatus.wrapperExists
        && !primaryCandidate.isManagedShim
        && normalizeComparablePath(primaryCandidate.path, platform) !== normalizeComparablePath(baseStatus.wrapperPath, platform)
      ) {
        const reason = `"${primaryCandidate.path}" precedes the current PaperQuay CLI wrapper "${baseStatus.wrapperPath}".`;
        const suggestion = 'Remove the older PaperQuay path entry or repair shims so the current installation is resolved first.';
        shadowers.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          name: primaryCandidate.name,
          ext: primaryCandidate.ext,
          isManagedShim: false,
          isPaperQuay: true,
          reason,
          suggestion,
        });
        issues.push({
          code: 'SHADOWED_BY_OTHER_PQ',
          severity: 'warning',
          message: reason,
          path: primaryCandidate.path,
          dir: primaryCandidate.dir,
          suggestion,
        });
      }
    } else if (shadowers.length === 0) {
      issues.push({
        code: 'NOT_ON_PATH',
        severity: 'warning',
        message: 'pq CLI was not found on PATH.',
        suggestion: 'Add PaperQuay to your HKCU user PATH via PaperQuay Settings or "pq setup path --add".',
      });
    }
  } else {
    primaryCandidate = candidates[0] || null;
    if (!primaryCandidate) {
      issues.push({
        code: 'NOT_ON_PATH',
        severity: 'warning',
        message: 'pq CLI was not found on PATH.',
        suggestion: 'Install a shim in ~/.local/bin via "pq setup shim --dir ~/.local/bin" or add the wrapper directory to PATH.',
      });
    } else if (!primaryCandidate.isPaperQuay) {
      const reason = `"${primaryCandidate.path}" shadows PaperQuay CLI on PATH (non-PaperQuay binary takes precedence).`;
      const suggestion = 'Reorder PATH or place a PaperQuay shim ahead of the conflicting binary.';
      shadowers.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        name: primaryCandidate.name,
        ext: primaryCandidate.ext,
        isManagedShim: false,
        isPaperQuay: false,
        reason,
        suggestion,
      });
      issues.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        severity: 'error',
        message: reason,
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        suggestion,
      });
    } else if (primaryCandidate.isManagedShim && primaryCandidate.shimTarget && !isExistingFile(primaryCandidate.shimTarget)) {
      const reason = `Managed shim "${primaryCandidate.path}" points to missing target "${primaryCandidate.shimTarget}".`;
      const suggestion = `Repair the shim in "${primaryCandidate.dir}" via "pq setup shim --fix".`;
      shadowers.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        name: primaryCandidate.name,
        ext: primaryCandidate.ext,
        isManagedShim: true,
        isPaperQuay: true,
        reason,
        suggestion,
      });
      issues.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        severity: 'warning',
        message: reason,
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        suggestion,
      });
      pushRepairDir(primaryCandidate.dir);
    } else if (
      isPackaged
      && baseStatus.wrapperExists
      && !primaryCandidate.isManagedShim
      && normalizeComparablePath(primaryCandidate.path, platform) !== normalizeComparablePath(baseStatus.wrapperPath, platform)
      && safeRealpath(primaryCandidate.path) !== safeRealpath(baseStatus.wrapperPath)
    ) {
      const reason = `"${primaryCandidate.path}" precedes the current PaperQuay CLI wrapper "${baseStatus.wrapperPath}".`;
      const suggestion = 'Update the symlink or shim to point to the current PaperQuay installation.';
      shadowers.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        name: primaryCandidate.name,
        ext: primaryCandidate.ext,
        isManagedShim: false,
        isPaperQuay: true,
        reason,
        suggestion,
      });
      issues.push({
        code: 'SHADOWED_BY_OTHER_PQ',
        severity: 'warning',
        message: reason,
        path: primaryCandidate.path,
        dir: primaryCandidate.dir,
        suggestion,
      });
    }
  }

  // Bundle freshness / integrity check
  /** @type {string[]} */
  const bundleProblems = [];
  if (bundleDir && isExistingDir(bundleDir)) {
    if (!isPackaged && repoRoot && isExistingFile(path.join(repoRoot, 'package.json'))) {
      bundleProblems.push(...auditMcpBundle({ root: repoRoot, outDir: bundleDir }));
    } else {
      bundleProblems.push(...verifyInstalledMcpBundle({ bundleDir }));
      if (!isExistingFile(path.join(bundleDir, 'cli.cjs'))) {
        bundleProblems.push(`missing cli.cjs in ${bundleDir}`);
      }
    }
  } else if (isPackaged && bundleDir) {
    bundleProblems.push(`bundled CLI/MCP directory missing: ${bundleDir}`);
  }

  if (bundleProblems.length > 0) {
    issues.push({
      code: 'BUNDLE_STALE',
      severity: isPackaged ? 'error' : 'warning',
      message: `Bundled CLI/MCP runtime is stale or incomplete: ${bundleProblems.join('; ')}`,
      path: bundleDir,
      suggestion: isPackaged ? 'Reinstall PaperQuay to restore the bundled CLI runtime.' : 'Run "npm run mcp:bundle" to refresh packaging/mcp.',
    });
  }

  // Version drift check (manifest static check + optional subprocess probe)
  /** @type {string | null} */
  let detectedVersion = null;
  if (bundleDir && isExistingFile(path.join(bundleDir, 'bundle-manifest.json'))) {
    const manifest = readJsonSafe(path.join(bundleDir, 'bundle-manifest.json'));
    if (typeof manifest?.version === 'string' && manifest.version.trim()) {
      detectedVersion = manifest.version.trim();
    }
  }

  const resolvedPathCommand = primaryCandidate ? primaryCandidate.path : baseStatus.resolvedPathCommand;
  const onPath = Boolean(primaryCandidate);

  if (resolvedPathCommand && options.probeVersion) {
    let rawVersionOutput = null;
    if (typeof options.probeVersion === 'function') {
      try {
        rawVersionOutput = options.probeVersion(resolvedPathCommand);
      } catch {
        rawVersionOutput = null;
      }
    } else if (options.probeVersion === true && primaryCandidate?.isPaperQuay) {
      try {
        if (platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPathCommand)) {
          rawVersionOutput = execFileSync('cmd.exe', ['/d', '/c', resolvedPathCommand, '--version'], {
            encoding: 'utf8',
            timeout: 2500,
            windowsHide: true,
          });
        } else {
          rawVersionOutput = execFileSync(resolvedPathCommand, ['--version'], {
            encoding: 'utf8',
            timeout: 2500,
            windowsHide: true,
          });
        }
      } catch {
        rawVersionOutput = null;
      }
    }
    const parsedProbe = parseSemverToken(rawVersionOutput);
    if (parsedProbe) {
      detectedVersion = parsedProbe;
    }
  }

  if (expectedVersion && detectedVersion && detectedVersion !== expectedVersion) {
    issues.push({
      code: 'VERSION_DRIFT',
      severity: 'warning',
      message: `Resolved pq CLI version v${detectedVersion} differs from current PaperQuay v${expectedVersion}.`,
      path: resolvedPathCommand || bundleDir,
      suggestion: isPackaged
        ? 'Update PATH or repair bridge shims to point to the current PaperQuay installation.'
        : 'Run "npm run mcp:bundle" and verify PATH points to the current build.',
    });
  }

  const issueCodes = [...new Set(issues.map((item) => item.code))];
  const healthy = baseStatus.installed && issues.length === 0;

  return {
    ...baseStatus,
    onPath,
    resolvedPathCommand,
    platform,
    expectedVersion: expectedVersion || null,
    detectedVersion,
    bundleDir,
    bundleHealthy: bundleProblems.length === 0,
    bundleProblems,
    pathEntries,
    candidates,
    shadowers,
    issues,
    issueCodes,
    healthy,
    repairableShimDirs,
  };
}

/**
 * List `paperquay-*` skill directories containing `SKILL.md`.
 * @param {string} rootDir
 * @returns {string[]}
 */
function listSkillNames(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  try {
    return fs.readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && entry.name.startsWith(SKILL_PREFIX))
      .filter((entry) => fs.existsSync(path.join(rootDir, entry.name, 'SKILL.md')))
      .map((entry) => entry.name)
      .sort(compareCodepoint);
  } catch {
    return [];
  }
}

/**
 * Recursively hash a skill directory, ignoring root `paperquay-skill.json`.
 * @param {string} rootDir
 * @param {Buffer | string | null} [entrypoint]
 * @returns {string}
 */
function hashSkillDirectory(rootDir, entrypoint = null) {
  const hash = crypto.createHash('sha256');
  /** @type {Array<{ rel: string; full: string; link?: boolean }>} */
  const files = [];
  /**
   * @param {string} dir
   * @param {string} [prefix]
   */
  const walk = (dir, prefix = '') => {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareCodepoint(a.name, b.name));
    for (const entry of entries) {
      if (prefix === '' && entry.name === SKILL_META_FILE) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        files.push({ rel, full });
      } else if (entry.isSymbolicLink()) {
        files.push({ rel, full, link: true });
      }
    }
  };
  walk(rootDir);
  for (const { rel, full, link } of files) {
    hash.update(rel);
    hash.update('\0');
    if (link) hash.update(`symlink:${fs.readlinkSync(full)}`);
    else if (rel === 'SKILL.md' && entrypoint) hash.update(entrypoint);
    else hash.update(fs.readFileSync(full));
    hash.update('\0');
  }
  return hash.digest('hex');
}

/**
 * Compare a source skills directory against a target directory.
 * @param {{ sourceDir: string; targetDir: string; version: string }} options
 */
function compareSkillsDirs({ sourceDir, targetDir, version }) {
  const sourceNames = listSkillNames(sourceDir);
  const targetNames = listSkillNames(targetDir);
  const missing = sourceNames.filter((name) => !targetNames.includes(name));
  /** @type {string[]} */
  const missingMeta = [];
  /** @type {string[]} */
  const staleMeta = [];
  /** @type {string[]} */
  const changed = [];

  for (const name of sourceNames) {
    const srcSkillDir = path.join(sourceDir, name);
    const dstSkillDir = path.join(targetDir, name);
    if (!fs.existsSync(path.join(srcSkillDir, 'SKILL.md')) || !fs.existsSync(path.join(dstSkillDir, 'SKILL.md'))) {
      continue;
    }
    const srcHash = hashSkillDirectory(srcSkillDir);
    const dstHash = hashSkillDirectory(dstSkillDir);
    if (srcHash !== dstHash) {
      changed.push(name);
      continue;
    }
    const meta = readJsonSafe(path.join(dstSkillDir, SKILL_META_FILE));
    if (!meta) {
      missingMeta.push(name);
    } else if (meta.version !== version) {
      staleMeta.push(name);
    }
  }

  const orphaned = targetNames.filter((name) => !sourceNames.includes(name));
  const inSync = missing.length === 0 && changed.length === 0 && orphaned.length === 0;
  const strictInSync = inSync && missingMeta.length === 0 && staleMeta.length === 0;
  return {
    sourceNames,
    targetNames,
    missing,
    changed,
    missingMeta,
    staleMeta,
    orphaned,
    inSync,
    strictInSync,
  };
}

/**
 * Resolve bundled `paperquay-skills` source directory.
 * @param {{ isPackaged?: boolean; resourcesPath?: string; appPath?: string; repoRoot?: string }} [options]
 * @returns {string}
 */
function resolveBundledSkillsSourceDir({
  isPackaged = false,
  resourcesPath = '',
  appPath = '',
  repoRoot = '',
} = {}) {
  const packagedDir = resourcesPath ? path.join(resourcesPath, 'paperquay-skills') : '';
  const appSkillsDir = appPath ? path.join(appPath, 'skills') : '';
  const repoSkillsDir = repoRoot ? path.join(repoRoot, 'skills') : '';
  if (isPackaged && packagedDir && isExistingDir(packagedDir)) return packagedDir;
  if (packagedDir && isExistingDir(packagedDir)) return packagedDir;
  if (repoSkillsDir && isExistingDir(repoSkillsDir)) return repoSkillsDir;
  if (appSkillsDir && isExistingDir(appSkillsDir)) return appSkillsDir;
  return isPackaged ? packagedDir : (repoSkillsDir || appSkillsDir || packagedDir);
}

/**
 * @param {string} dirPath
 * @returns {string}
 */
function safeRealpath(dirPath) {
  try {
    return safeRealpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

/**
 * Detect local non-symlink directories that host or can host `paperquay-*` skills.
 * @param {{ homeDir?: string; env?: Record<string, string | undefined>; repoRoot?: string }} [options]
 * @returns {string[]}
 */
function detectLocalSkillTargets({
  homeDir = os.homedir(),
  env = process.env,
  repoRoot = '',
} = {}) {
  const fromEnv = typeof env?.PAPERQUAY_SKILLS_DIR === 'string' && env.PAPERQUAY_SKILLS_DIR.trim()
    ? path.resolve(env.PAPERQUAY_SKILLS_DIR.trim())
    : '';
  const siblingSkills = repoRoot ? path.resolve(repoRoot, '..', 'skills') : '';
  const candidates = [
    ...(fromEnv ? [fromEnv] : []),
    ...(siblingSkills ? [siblingSkills] : []),
    path.join(homeDir, '.agent-skills-canonical'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.agents', 'skills'),
  ];

  const seen = new Set();
  /** @type {string[]} */
  const resolved = [];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const isExplicit = Boolean(fromEnv && path.resolve(candidate) === fromEnv)
      || Boolean(siblingSkills && path.resolve(candidate) === siblingSkills);
    let entries = /** @type {fs.Dirent[]} */ ([]);
    try {
      entries = fs.readdirSync(candidate, { withFileTypes: true }).filter((e) => e.name.startsWith(SKILL_PREFIX));
    } catch {
      entries = [];
    }

    if (!isExplicit && entries.length === 0) continue;
    if (!isExplicit && entries.every((entry) => entry.isSymbolicLink())) continue;

    const real = safeRealpath(candidate);
    if (seen.has(real)) continue;
    seen.add(real);
    resolved.push(candidate);
  }

  return resolved;
}

/**
 * Inspect local skills sync status against bundled `paperquay-skills`.
 * @param {{
 *   sourceDir: string;
 *   targetDirs?: string[];
 *   extraTargetDirs?: string[];
 *   homeDir?: string;
 *   env?: Record<string, string | undefined>;
 *   repoRoot?: string;
 *   version: string;
 * }} options
 */
function inspectSkillsSyncStatus({
  sourceDir,
  targetDirs = undefined,
  extraTargetDirs = [],
  homeDir = os.homedir(),
  env = process.env,
  repoRoot = '',
  version,
}) {
  const sourceExists = Boolean(sourceDir && isExistingDir(sourceDir));
  const sourceSkillNames = sourceExists ? listSkillNames(sourceDir) : [];
  const normalizedExtraTargetDirs = Array.isArray(extraTargetDirs)
    ? extraTargetDirs
      .filter((dir) => typeof dir === 'string' && dir.trim().length > 0)
      .map((dir) => dir.trim())
    : [];
  const pathKey = (/** @type {string} */ dir) => process.platform === 'win32'
    ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const customKeys = new Set(normalizedExtraTargetDirs.map(pathKey));
  const mergedTargets = [...(Array.isArray(targetDirs)
    ? targetDirs : detectLocalSkillTargets({ homeDir, env, repoRoot })), ...normalizedExtraTargetDirs];
  const targets = [...new Map(mergedTargets.map((dir) => [pathKey(dir), dir])).values()];

  const inspectedTargets = targets.map((targetDir) => {
    const exists = isExistingDir(targetDir);
    if (!exists || !sourceExists) {
      return {
        targetDir,
        source: customKeys.has(pathKey(targetDir)) ? 'custom' : 'auto',
        exists,
        inSync: false,
        strictInSync: false,
        missing: sourceSkillNames,
        changed: /** @type {string[]} */ ([]),
        missingMeta: /** @type {string[]} */ ([]),
        staleMeta: /** @type {string[]} */ ([]),
        orphaned: /** @type {string[]} */ ([]),
        needsSync: sourceExists && sourceSkillNames.length > 0,
      };
    }
    const diff = compareSkillsDirs({ sourceDir, targetDir, version });
    return {
      targetDir,
      source: customKeys.has(pathKey(targetDir)) ? 'custom' : 'auto',
      exists: true,
      inSync: diff.inSync,
      strictInSync: diff.strictInSync,
      missing: diff.missing,
      changed: diff.changed,
      missingMeta: diff.missingMeta,
      staleMeta: diff.staleMeta,
      orphaned: diff.orphaned,
      needsSync: !diff.strictInSync,
    };
  });

  const anyNeedsSync = inspectedTargets.some((t) => t.needsSync);
  const allInSync = inspectedTargets.length > 0 && !anyNeedsSync;

  return {
    sourceDir: sourceDir || '',
    sourceExists,
    version,
    sourceSkillNames,
    targets: inspectedTargets,
    allInSync,
    anyNeedsSync,
  };
}

/**
 * Validate that a target path is safe to mutate:
 * - No null bytes, must be absolute.
 * - Rejects symlinks on the target itself and its parent directory (or any component
 *   inside an allowed root).
 * - If `allowedRoots` is provided, confirms realpath stays inside one of the roots.
 *
 * @param {string} rawTargetPath
 * @param {{
 *   expectKind?: 'file' | 'dir';
 *   allowedRoots?: readonly string[];
 *   allowMissingTarget?: boolean;
 *   allowMissingParent?: boolean;
 * }} [options]
 * @returns {{ resolvedPath: string; exists: boolean }}
 */
function assertSafeSyncTargetPath(rawTargetPath, options = {}) {
  if (typeof rawTargetPath !== 'string' || !rawTargetPath.trim() || rawTargetPath.includes('\0')) {
    throw new Error('INVALID_SYNC_TARGET: target path must be a non-empty string without null bytes');
  }

  const trimmed = rawTargetPath.trim();
  const resolvedPath = path.resolve(trimmed);
  const expectKind = options.expectKind || 'file';

  if (path.parse(resolvedPath).root === resolvedPath) {
    throw new Error(`INVALID_SYNC_TARGET: refusing to sync into filesystem root ${resolvedPath}`);
  }

  // Reject symlink on the target itself if it exists (using lstatSync so broken symlinks are caught too).
  /** @type {fs.Stats | null} */
  let targetLstat = null;
  try {
    targetLstat = fs.lstatSync(resolvedPath);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
      throw new Error(`TARGET_ACCESS_ERROR: cannot inspect ${resolvedPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (targetLstat) {
    if (targetLstat.isSymbolicLink()) {
      throw new Error(`SYMLINK_TARGET_FORBIDDEN: refusing to write through symbolic link ${resolvedPath}`);
    }
    if (expectKind === 'file' && !targetLstat.isFile()) {
      throw new Error(`INVALID_SYNC_TARGET: expected file at ${resolvedPath}`);
    }
    if (expectKind === 'dir' && !targetLstat.isDirectory()) {
      throw new Error(`INVALID_SYNC_TARGET: expected directory at ${resolvedPath}`);
    }
  } else if (options.allowMissingTarget !== true) {
    throw new Error(`TARGET_MISSING: target path does not exist: ${resolvedPath}`);
  }

  // Validate parent directory exists and is not a symlink.
  const parentDir = expectKind === 'dir' && targetLstat ? resolvedPath : path.dirname(resolvedPath);
  /** @type {fs.Stats | null} */
  let parentLstat = null;
  try {
    parentLstat = fs.lstatSync(parentDir);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
      throw new Error(`PARENT_ACCESS_ERROR: cannot inspect parent directory ${parentDir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!parentLstat) {
    if (options.allowMissingParent !== true) {
      throw new Error(`PARENT_DIR_MISSING: parent directory does not exist: ${parentDir}`);
    }
  } else {
    if (parentLstat.isSymbolicLink()) {
      throw new Error(`SYMLINK_TARGET_FORBIDDEN: refusing to write inside symbolic link directory ${parentDir}`);
    }
    if (!parentLstat.isDirectory()) {
      throw new Error(`INVALID_SYNC_TARGET: parent path is not a directory: ${parentDir}`);
    }
  }

  // Check allowedRoots containment using realpath (prevents .. traversal and symlink escapes).
  if (Array.isArray(options.allowedRoots) && options.allowedRoots.length > 0) {
    let existingAncestor = resolvedPath;
    while (!fs.existsSync(existingAncestor)) {
      const next = path.dirname(existingAncestor);
      if (next === existingAncestor) break;
      existingAncestor = next;
    }
    // Check intermediate segments from root to existingAncestor inside allowed roots for symlinks.
    const realAncestor = safeRealpathSync(existingAncestor);
    const relativeTail = path.relative(existingAncestor, resolvedPath);
    const canonicalTarget = path.resolve(realAncestor, relativeTail);

    const matchedRoot = options.allowedRoots.find((allowedRoot) => {
      if (!allowedRoot || !fs.existsSync(allowedRoot)) return false;
      const realRoot = safeRealpathSync(allowedRoot);
      const rel = path.relative(realRoot, canonicalTarget);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    });

    if (!matchedRoot) {
      throw new Error(`PATH_OUTSIDE_ALLOWED_ROOT: ${resolvedPath} escapes allowed sync roots`);
    }

    // Also inspect every path segment between matchedRoot and existingAncestor for symlinks.
    const realRoot = safeRealpathSync(matchedRoot);
    const relFromRoot = path.relative(realRoot, resolvedPath);
    if (relFromRoot && !relFromRoot.startsWith('..')) {
      const segments = relFromRoot.split(path.sep).filter(Boolean);
      let cursor = realRoot;
      for (const segment of segments) {
        cursor = path.join(cursor, segment);
        try {
          if (fs.lstatSync(cursor).isSymbolicLink()) {
            throw new Error(`SYMLINK_TARGET_FORBIDDEN: symbolic link segment detected at ${cursor}`);
          }
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') break;
          throw error;
        }
      }
    }
  }

  return { resolvedPath, exists: Boolean(targetLstat) };
}

/**
 * Verify a target file is writable before creating backups or mutating it.
 * Checks both POSIX/Windows write mode bits and `fs.accessSync(W_OK)`.
 * @param {string} filePath
 */
function assertFileWritable(filePath) {
  if (!fs.existsSync(filePath)) return;
  const stat = fs.lstatSync(filePath);
  if ((stat.mode & 0o200) === 0) {
    throw new Error(`TARGET_READONLY: target file is read-only: ${filePath}`);
  }
  try {
    fs.accessSync(filePath, fs.constants.W_OK);
  } catch {
    throw new Error(`TARGET_READONLY: target file is not writable: ${filePath}`);
  }
}

/**
 * Format a deterministic filesystem-safe UTC timestamp for `.bak` filenames.
 * @param {Date | number | string} [now]
 * @returns {string}
 */
function formatBackupStamp(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  return (Number.isNaN(date.getTime()) ? new Date() : date)
    .toISOString()
    .replace(/[:.]/g, '-');
}

/**
 * Create a unique timestamped `.bak` copy of an existing file and verify that
 * the backup is readable and byte-identical before returning.
 *
 * @param {string} targetPath
 * @param {{ now?: Date | number | string }} [options]
 * @returns {{ backupPath: string; originalBytes: Buffer }}
 */
function createVerifiedFileBackup(targetPath, options = {}) {
  const originalBytes = fs.readFileSync(targetPath);
  const stamp = formatBackupStamp(options.now);
  const baseBackup = `${targetPath}.bak-${stamp}`;

  let backupPath = '';
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = attempt === 0 ? baseBackup : `${baseBackup}-${attempt}`;
    try {
      const fd = fs.openSync(candidate, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, originalBytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      backupPath = candidate;
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'EEXIST') {
        continue;
      }
      throw error;
    }
  }

  if (!backupPath) {
    throw new Error(`BACKUP_COLLISION_EXHAUSTED: could not allocate unique backup name for ${targetPath}`);
  }

  try {
    const readBack = fs.readFileSync(backupPath);
    if (Buffer.compare(originalBytes, readBack) !== 0) {
      throw new Error('backup content mismatch');
    }
  } catch (error) {
    try { fs.rmSync(backupPath, { force: true }); } catch {}
    throw new Error(`BACKUP_VERIFICATION_FAILED: backup for ${targetPath} could not be verified: ${error instanceof Error ? error.message : String(error)}`);
  }

  return { backupPath, originalBytes };
}

/**
 * Write UTF-8 text to a target file atomically via a unique sibling temp file.
 * @param {string} targetPath
 * @param {string} content
 */
function writeFileAtomically(targetPath, content) {
  const parentDir = path.dirname(targetPath);
  const tempName = `.${path.basename(targetPath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const tempPath = path.join(parentDir, tempName);
  const data = Buffer.from(content, 'utf8');

  let fd = null;
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

/**
 * Format `[mcp_servers.paperquay]` TOML block.
 * @param {{ command: string; args: string[]; env: Record<string, string> }} entry
 * @returns {string}
 */
function renderCodexPaperQuaySection(entry) {
  const lines = [
    '[mcp_servers.paperquay]',
    `command = ${quoteToml(entry.command)}`,
    'args = [',
    ...entry.args.map((arg) => `  ${quoteToml(arg)},`),
    ']',
  ];
  const envEntries = Object.entries(entry.env || {}).filter(([, v]) => v !== undefined && v !== null);
  if (envEntries.length > 0) {
    const inlinePairs = envEntries.map(([key, value]) =>
      (/^[A-Za-z0-9_-]+$/.test(key) ? key : quoteToml(key)) + ' = ' + quoteToml(value)).join(', ');
    lines.push(`env = { ${inlinePairs} }`);
  }
  return lines.join('\n');
}

/**
 * Update or insert `[mcp_servers.paperquay]` in Codex TOML without modifying
 * any other section or unrelated keys.
 * @param {string} existingToml
 * @param {{ command: string; args: string[]; env: Record<string, string> }} entry
 * @returns {string}
 */
function updateCodexTomlPaperQuaySection(existingToml, entry, parsed = inspectCodexToml(existingToml)) {
  const eol = existingToml.includes('\r\n') ? '\r\n' : '\n';
  const { serverEnd, envEnd, inlineStart, launch, managed, inlinePairs } = parsed;
  if (!parsed.entry) {
    const prefix = existingToml && !existingToml.endsWith('\n') ? eol : '';
    return existingToml + prefix + renderCodexPaperQuaySection(entry).replaceAll('\n', eol) + eol;
  }
  /** @type {{start: number; end: number; text: string}[]} */
  const edits = [];
  /** @param {CodexToken[]} tokens @param {string} text */
  function replaceTokens(tokens, text) {
    const start = tokens[0].start;
    const end = tokens[tokens.length - 1].end;
    if (tokens.some((token, i) => i && existingToml.slice(tokens[i - 1].end, token.start).includes('#'))) {
      tokens.forEach((token, index) => edits.push({ ...token, text: index === 0 ? text : '' }));
    } else {
      edits.push({ start, end, text });
    }
  }
  const missing = [];
  const additions = [];
  for (const [key, text] of [
    ['command', quoteToml(entry.command)],
    ['args', '[' + entry.args.map(quoteToml).join(', ') + ']'],
  ]) {
    const tokens = launch.get(key);
    if (!tokens) missing.push(key + ' = ' + text);
    else if (key === 'command' || JSON.stringify(parsed.entry.args) !== JSON.stringify(entry.args)) {
      replaceTokens(tokens, text);
    }
  }
  for (const key of PAPERQUAY_MANAGED_ENV_KEYS) {
    const tokens = managed.get(key);
    const value = entry.env[key];
    if (value === undefined) {
      if (tokens) replaceTokens(tokens, '');
    } else if (tokens) {
      edits.push({ ...tokens[tokens.length - 1], text: quoteToml(value) });
    } else {
      additions.push(key + ' = ' + quoteToml(value));
    }
  }
  if (inlineStart >= 0) {
    // Keep exactly one separator between surviving pairs, including when
    // adjacent managed entries disappear from the end of a TOML 1.0 table.
    let hasFollowing = false;
    for (const { name, comma } of [...inlinePairs].reverse()) {
      const keep = !managed.has(name) || entry.env[name] !== undefined;
      if (comma && (!keep || (!hasFollowing && name !== inlinePairs.at(-1)?.name))) edits.push({ ...comma, text: '' });
      hasFollowing ||= keep;
    }
    if (additions.length) edits.push({
      start: inlineStart, end: inlineStart, text: additions.join(', ') + (hasFollowing ? ', ' : ''),
    });
  } else if (envEnd < 0) {
    missing.push(...additions.map((pair) => 'env.' + pair));
  }
  /** @param {number} offset @param {string[]} lines */
  function insertLines(offset, lines) {
    if (!lines.length) return;
    const prefix = offset && existingToml[offset - 1] !== '\n' ? eol : '';
    edits.push({ start: offset, end: offset, text: prefix + lines.join(eol) + eol });
  }
  if (serverEnd < 0) missing.unshift('[mcp_servers.paperquay]');
  insertLines(Math.max(serverEnd, 0), missing);
  if (envEnd >= 0) insertLines(envEnd, additions);
  let result = existingToml;
  for (const edit of edits.sort((a, b) => b.start - a.start || b.end - a.end)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/**
 * Compute SHA-256 fingerprint of a config file's current contents (or `'missing'`
 * when the file does not yet exist). Used to detect external modifications
 * between preview and apply.
 * @param {boolean} exists
 * @param {string} rawContent
 * @returns {string}
 */
function computeConfigFingerprint(exists, rawContent) {
  if (!exists) return 'missing';
  return crypto.createHash('sha256').update(String(rawContent || ''), 'utf8').digest('hex');
}

/**
 * Compute desired env record by applying `allowParallelWrite` and `envFree`
 * cleanly on top of base env.
 * - In `env-free` mode (`options.envFree === true`), strips all PaperQuay-managed
 *   env keys (`PAPERQUAY_MANAGED_ENV_KEYS`, including `PAPERQUAY_MCP_ALLOW_PARALLEL`
 *   and `ELECTRON_RUN_AS_NODE`) while NEVER deleting user-defined custom env vars.
 * - In standard mode, merges `baseEnv`, sets/removes `PAPERQUAY_MCP_ALLOW_PARALLEL`
 *   according to `allowParallelWrite`, and preserves all user-defined custom env vars.
 *
 * @param {Record<string, string>} baseEnv
 * @param {boolean | undefined} allowParallelWrite
 * @param {Record<string, string>} [existingEnv]
 * @param {{ envFree?: boolean; dropEnvBlock?: boolean; targetLabel?: string }} [options]
 * @returns {Record<string, string>}
 */
function resolveTargetEnv(baseEnv, allowParallelWrite, existingEnv = {}, options = {}) {
  const envFree = options?.envFree === true;
  if (options?.dropEnvBlock === true) {
    assertUserPolicyEnvPreserved(existingEnv, {}, options?.targetLabel || 'MCP client config', {
      dropEnvBlock: true,
    });
    return {};
  }
  /** @type {Record<string, string>} */
  const next = { ...existingEnv };
  if (envFree) {
    for (const managedKey of PAPERQUAY_MANAGED_ENV_KEYS) {
      delete next[managedKey];
    }
    return next;
  }

  Object.assign(next, baseEnv);
  if (allowParallelWrite === true) {
    next.PAPERQUAY_MCP_ALLOW_PARALLEL = '1';
  } else if (allowParallelWrite === false) {
    delete next.PAPERQUAY_MCP_ALLOW_PARALLEL;
  }
  return next;
}

/**
 * Shared pure calculation engine used by both `previewMcpClientSyncAtomic` and
 * `syncMcpClientConfigsAtomic`. Validates the target path, reads existing file
 * state, computes exact before/after snippets, full next file content, action,
 * and content fingerprint without performing any disk writes.
 *
 * @param {{
 *   targetItem: {
 *     id?: string;
 *     configPath: string;
 *     label?: string;
 *     format?: McpConfigFormat;
 *     disallowEnv?: boolean;
 *     dropEnvBlock?: boolean;
 *     supportsEnv?: boolean;
 *   };
 *   desiredConfig: { command: string; args: string[]; env?: Record<string, string> };
 *   description?: string;
 *   allowParallelWrite?: boolean;
 *   envFree?: boolean;
 *   dropEnvBlock?: boolean;
 *   allowedRoots?: readonly string[];
 *   createMissing?: boolean;
 *   descriptionOnly?: boolean;
 * }} options
 */
function computeMcpClientConfigMutation({
  targetItem,
  desiredConfig,
  description = '',
  allowParallelWrite = undefined,
  envFree = false,
  dropEnvBlock = false,
  allowedRoots = undefined,
  createMissing = false,
  descriptionOnly = false,
}) {
  const rawPath = targetItem?.configPath || '';
  const label = targetItem?.label || rawPath;
  const shouldDropEnvBlock = Boolean(
    dropEnvBlock
    || targetItem?.dropEnvBlock === true
    || targetItem?.disallowEnv === true
    || targetItem?.supportsEnv === false,
  );
  const { resolvedPath, exists } = assertSafeSyncTargetPath(rawPath, {
    expectKind: 'file',
    allowedRoots,
    allowMissingTarget: createMissing,
    allowMissingParent: false,
  });

  const isToml = targetItem?.format === 'codex-toml' || resolvedPath.toLowerCase().endsWith('.toml');
  const existingRaw = exists ? fs.readFileSync(resolvedPath, 'utf8') : '';
  const fingerprint = computeConfigFingerprint(exists, existingRaw);

  let nextContent = '';
  let beforeSnippet = '';
  let afterSnippet = '';
  let hadPaperQuayEntry = false;
  /** @type {McpConfigFormat} */
  let resolvedFormat = isToml ? 'codex-toml' : (targetItem?.format || 'mcpServers-json');

  if (isToml) {
    const parsed = inspectCodexToml(existingRaw);
    const parsedExisting = parsed.entry;
    hadPaperQuayEntry = Boolean(parsedExisting);
    beforeSnippet = parsed.snippet;
    const existingEnv = parsedExisting?.env || {};
    const nextEnv = resolveTargetEnv(
      normalizeEnvRecord(desiredConfig?.env),
      allowParallelWrite,
      existingEnv,
      { envFree, dropEnvBlock: shouldDropEnvBlock, targetLabel: resolvedPath },
    );
    for (const [key, value] of Object.entries(existingEnv)) {
      if (PAPERQUAY_MANAGED_ENV_KEYS.includes(key)) continue;
      if (shouldDropEnvBlock) throw new Error('ENV_POLICY_CONFLICT: cannot discard custom Codex env entries.');
      nextEnv[key] = value;
    }
    assertUserPolicyEnvPreserved(existingEnv, nextEnv, resolvedPath, {
      dropEnvBlock: shouldDropEnvBlock,
    });
    const nextEntry = {
      command: desiredConfig.command,
      args: [...desiredConfig.args],
      env: nextEnv,
    };
    nextContent = updateCodexTomlPaperQuaySection(existingRaw, nextEntry, parsed);
    afterSnippet = inspectCodexToml(nextContent).snippet;
  } else {
    /** @type {Record<string, any>} */
    let doc = {};
    if (exists) {
      const parsed = JSON.parse(existingRaw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`INVALID_CONFIG_JSON: expected JSON object in ${resolvedPath}`);
      }
      doc = parsed;
    }

    const isProma = targetItem?.format === 'proma-json'
      || Boolean(doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers) && doc.servers.paperquay);
    resolvedFormat = isProma ? 'proma-json' : 'mcpServers-json';

    if (isProma) {
      if (!doc.servers || typeof doc.servers !== 'object' || Array.isArray(doc.servers)) {
        doc.servers = {};
      }
      const hasPrev = Boolean(doc.servers.paperquay && typeof doc.servers.paperquay === 'object' && !Array.isArray(doc.servers.paperquay));
      hadPaperQuayEntry = hasPrev;
      const prev = hasPrev ? doc.servers.paperquay : {};
      beforeSnippet = hasPrev ? JSON.stringify({ servers: { paperquay: prev } }, null, 2) : '';

      if (descriptionOnly) {
        if (!doc.servers.paperquay) {
          throw new Error(`MISSING_PAPERQUAY_ENTRY: no servers.paperquay entry in ${resolvedPath}`);
        }
        doc.servers.paperquay = {
          ...prev,
          ...(description ? { description } : {}),
        };
      } else {
        const existingEnv = normalizeEnvRecord(prev.env);
        const nextEnv = resolveTargetEnv(
          normalizeEnvRecord(desiredConfig?.env),
          allowParallelWrite,
          existingEnv,
          { envFree, dropEnvBlock: shouldDropEnvBlock, targetLabel: resolvedPath },
        );
        assertUserPolicyEnvPreserved(existingEnv, nextEnv, resolvedPath, {
          dropEnvBlock: shouldDropEnvBlock,
        });
        /** @type {Record<string, any>} */
        const updatedEntry = {
          ...prev,
          type: typeof prev.type === 'string' && prev.type ? prev.type : 'stdio',
          command: desiredConfig.command,
          args: [...desiredConfig.args],
          enabled: typeof prev.enabled === 'boolean' ? prev.enabled : true,
        };
        if (Object.keys(nextEnv).length > 0) {
          updatedEntry.env = nextEnv;
        } else {
          delete updatedEntry.env;
        }
        if (description) {
          updatedEntry.description = description;
        }
        doc.servers.paperquay = updatedEntry;
      }
      afterSnippet = JSON.stringify({ servers: { paperquay: doc.servers.paperquay } }, null, 2);
    } else {
      if (!doc.mcpServers || typeof doc.mcpServers !== 'object' || Array.isArray(doc.mcpServers)) {
        doc.mcpServers = {};
      }
      const hasPrev = Boolean(doc.mcpServers.paperquay && typeof doc.mcpServers.paperquay === 'object' && !Array.isArray(doc.mcpServers.paperquay));
      hadPaperQuayEntry = hasPrev;
      const prev = hasPrev ? doc.mcpServers.paperquay : {};
      beforeSnippet = hasPrev ? JSON.stringify({ mcpServers: { paperquay: prev } }, null, 2) : '';

      const existingEnv = normalizeEnvRecord(prev.env);
      const nextEnv = resolveTargetEnv(
        normalizeEnvRecord(desiredConfig?.env),
        allowParallelWrite,
        existingEnv,
        { envFree, dropEnvBlock: shouldDropEnvBlock, targetLabel: resolvedPath },
      );
      assertUserPolicyEnvPreserved(existingEnv, nextEnv, resolvedPath, {
        dropEnvBlock: shouldDropEnvBlock,
      });
      /** @type {Record<string, any>} */
      const updatedEntry = {
        ...prev,
        command: desiredConfig.command,
        args: [...desiredConfig.args],
      };
      if (Object.keys(nextEnv).length > 0) {
        updatedEntry.env = nextEnv;
      } else {
        delete updatedEntry.env;
      }
      if (typeof prev.description === 'string' && description) {
        updatedEntry.description = description;
      }
      doc.mcpServers.paperquay = updatedEntry;
      afterSnippet = JSON.stringify({ mcpServers: { paperquay: doc.mcpServers.paperquay } }, null, 2);
    }

    nextContent = `${JSON.stringify(doc, null, 2)}\n`;
  }

  /** @type {'create' | 'insert' | 'update' | 'up-to-date'} */
  const action = !exists
    ? 'create'
    : existingRaw === nextContent
      ? 'up-to-date'
      : hadPaperQuayEntry
        ? 'update'
        : 'insert';

  return {
    id: targetItem?.id || resolvedPath,
    label,
    configPath: resolvedPath,
    format: resolvedFormat,
    exists,
    action,
    beforeSnippet,
    afterSnippet,
    existingRaw,
    nextContent,
    fingerprint,
  };
}

/**
 * Preview MCP client config changes without mutating any files on disk.
 * Shares `computeMcpClientConfigMutation` with `syncMcpClientConfigsAtomic`.
 *
 * @param {{
 *   targets: Array<{
 *     id?: string;
 *     configPath: string;
 *     label?: string;
 *     format?: McpConfigFormat;
 *     disallowEnv?: boolean;
 *     dropEnvBlock?: boolean;
 *     supportsEnv?: boolean;
 *   }>;
 *   desiredConfig: { command: string; args: string[]; env?: Record<string, string> };
 *   description?: string;
 *   allowParallelWrite?: boolean;
 *   envFree?: boolean;
 *   dropEnvBlock?: boolean;
 *   allowedRoots?: readonly string[];
 *   createMissing?: boolean;
 *   descriptionOnly?: boolean;
 * }} options
 * @returns {{ ok: boolean; items: McpClientSyncPreviewItem[] }}
 */
function previewMcpClientSyncAtomic({
  targets,
  desiredConfig,
  description = '',
  allowParallelWrite = undefined,
  envFree = false,
  dropEnvBlock = false,
  allowedRoots = undefined,
  createMissing = false,
  descriptionOnly = false,
}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: true, items: [] };
  }

  /** @type {McpClientSyncPreviewItem[]} */
  const items = [];
  let hasErrors = false;

  for (const targetItem of targets) {
    const rawPath = targetItem?.configPath || '';
    const label = targetItem?.label || rawPath;
    try {
      const mutation = computeMcpClientConfigMutation({
        targetItem,
        desiredConfig,
        description,
        allowParallelWrite,
        envFree,
        dropEnvBlock,
        allowedRoots,
        createMissing,
        descriptionOnly,
      });
      items.push({
        id: mutation.id,
        label: mutation.label,
        configPath: mutation.configPath,
        format: mutation.format,
        action: mutation.action,
        beforeSnippet: mutation.beforeSnippet,
        afterSnippet: mutation.afterSnippet,
        fingerprint: mutation.fingerprint,
        error: null,
      });
    } catch (error) {
      hasErrors = true;
      items.push({
        id: targetItem?.id || rawPath,
        label,
        configPath: rawPath,
        format: targetItem?.format || (rawPath.toLowerCase().endsWith('.toml') ? 'codex-toml' : 'mcpServers-json'),
        action: 'error',
        beforeSnippet: '',
        afterSnippet: '',
        fingerprint: '',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { ok: !hasErrors, items };
}

/**
 * Atomically sync one or more external MCP client configs with per-target
 * path/symlink validation, optional fingerprint conflict checking, unique
 * verified `.bak` creation, and atomic replace.
 * A failure on any target never corrupts or rolls back other targets.
 *
 * @param {{
 *   targets: Array<{
 *     id?: string;
 *     configPath: string;
 *     label?: string;
 *     format?: McpConfigFormat;
 *     disallowEnv?: boolean;
 *     dropEnvBlock?: boolean;
 *     supportsEnv?: boolean;
 *   }>;
 *   desiredConfig: { command: string; args: string[]; env?: Record<string, string> };
 *   description?: string;
 *   allowParallelWrite?: boolean;
 *   envFree?: boolean;
 *   dropEnvBlock?: boolean;
 *   expectedFingerprints?: Record<string, string>;
 *   now?: Date | number | string;
 *   allowedRoots?: readonly string[];
 *   createMissing?: boolean;
 *   descriptionOnly?: boolean;
 * }} options
 * @returns {{
 *   ok: boolean;
 *   updatedCount: number;
 *   skippedCount: number;
 *   failedCount: number;
 *   results: AtomicSyncItemResult[];
 * }}
 */
function syncMcpClientConfigsAtomic({
  targets,
  desiredConfig,
  description = '',
  allowParallelWrite = undefined,
  envFree = false,
  dropEnvBlock = false,
  expectedFingerprints = undefined,
  now = new Date(),
  allowedRoots = undefined,
  createMissing = false,
  descriptionOnly = false,
}) {
  if (!Array.isArray(targets) || targets.length === 0) {
    return {
      ok: true,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  /** @type {AtomicSyncItemResult[]} */
  const results = [];
  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  for (const targetItem of targets) {
    const rawPath = targetItem?.configPath || '';
    const label = targetItem?.label || rawPath;
    try {
      const mutation = computeMcpClientConfigMutation({
        targetItem,
        desiredConfig,
        description,
        allowParallelWrite,
        envFree,
        dropEnvBlock,
        allowedRoots,
        createMissing,
        descriptionOnly,
      });

      if (expectedFingerprints != null) {
        const hasOwn = (/** @type {string} */ key) => Object.prototype.hasOwnProperty.call(expectedFingerprints, key);
        const expectedFp = hasOwn(rawPath)
          ? expectedFingerprints[rawPath]
          : hasOwn(mutation.configPath)
            ? expectedFingerprints[mutation.configPath]
            : (targetItem?.id && hasOwn(targetItem.id) ? expectedFingerprints[targetItem.id] : undefined);
        if (typeof expectedFp !== 'string' || expectedFp.trim().length === 0 || expectedFp !== mutation.fingerprint) {
          throw new Error(
            `CONFIG_CONFLICT: ${mutation.configPath} changed externally since preview; refresh preview before syncing`,
          );
        }
      }

      if (mutation.exists) {
        assertFileWritable(mutation.configPath);
      }

      if (mutation.action === 'up-to-date') {
        skippedCount += 1;
        results.push({
          target: mutation.configPath,
          label: mutation.label,
          status: 'up-to-date',
          backupPath: null,
          error: null,
        });
        continue;
      }

      /** @type {string | null} */
      let backupPath = null;
      if (mutation.exists) {
        const backup = createVerifiedFileBackup(mutation.configPath, { now });
        backupPath = backup.backupPath;
      }

      writeFileAtomically(mutation.configPath, mutation.nextContent);
      updatedCount += 1;
      results.push({
        target: mutation.configPath,
        label: mutation.label,
        status: 'updated',
        backupPath,
        error: null,
      });
    } catch (error) {
      failedCount += 1;
      results.push({
        target: rawPath,
        label,
        status: 'failed',
        backupPath: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    ok: failedCount === 0,
    updatedCount,
    skippedCount,
    failedCount,
    results,
  };
}

/**
 * Copy a directory tree without following symlinks and verify each copied file.
 * @param {string} srcDir
 * @param {string} dstDir
 */
function copyDirectoryVerified(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcChild = path.join(srcDir, entry.name);
    const dstChild = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyDirectoryVerified(srcChild, dstChild);
    } else if (entry.isFile()) {
      const content = fs.readFileSync(srcChild);
      fs.writeFileSync(dstChild, content);
      const readBack = fs.readFileSync(dstChild);
      if (Buffer.compare(content, readBack) !== 0) {
        throw new Error(`BACKUP_VERIFICATION_FAILED: copy mismatch for ${dstChild}`);
      }
    }
  }
}

/**
 * Allocate a unique timestamped backup directory under `targetDir` for existing
 * `paperquay-*` skills and copy/verify every existing skill into it.
 *
 * @param {string} targetDir
 * @param {string[]} existingSkillNames
 * @param {{ now?: Date | number | string }} [options]
 * @returns {string | null}
 */
function createVerifiedSkillsBackupDir(targetDir, existingSkillNames, options = {}) {
  if (!existingSkillNames || existingSkillNames.length === 0) return null;
  const stamp = formatBackupStamp(options.now);
  const baseBackup = path.join(targetDir, `.paperquay-skills.bak-${stamp}`);
  let backupDir = '';
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const candidate = attempt === 0 ? baseBackup : `${baseBackup}-${attempt}`;
    try {
      fs.mkdirSync(candidate, { recursive: false });
      backupDir = candidate;
      break;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'EEXIST') continue;
      throw error;
    }
  }
  if (!backupDir) {
    throw new Error(`BACKUP_COLLISION_EXHAUSTED: could not allocate skills backup directory in ${targetDir}`);
  }
  try {
    for (const skillName of existingSkillNames) {
      const src = path.join(targetDir, skillName);
      if (!fs.existsSync(src)) continue;
      const stat = fs.lstatSync(src);
      if (stat.isSymbolicLink()) continue;
      copyDirectoryVerified(src, path.join(backupDir, skillName));
    }
  } catch (error) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    throw error;
  }
  return backupDir;
}

/**
 * Atomically sync bundled `paperquay-*` skills to one or more target directories.
 * Validates realpath & rejects symlinks, creates a unique verified `.bak` snapshot
 * before modifying each target, and stages writes in a sibling temp folder before
 * swapping. One target failing never corrupts other targets.
 *
 * @param {{
 *   sourceDir: string;
 *   targetDirs: string[];
 *   version: string;
 *   now?: Date | number | string;
 *   allowedRoots?: readonly string[];
 *   createMissingDir?: boolean;
 * }} options
 * @returns {{
 *   ok: boolean;
 *   updatedCount: number;
 *   skippedCount: number;
 *   failedCount: number;
 *   results: AtomicSyncItemResult[];
 * }}
 */
function syncSkillsTargetsAtomic({
  sourceDir,
  targetDirs,
  version,
  now = new Date(),
  allowedRoots = undefined,
  createMissingDir = false,
}) {
  if (!Array.isArray(targetDirs) || targetDirs.length === 0) {
    return {
      ok: true,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  /** @type {AtomicSyncItemResult[]} */
  const results = [];
  let updatedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;

  if (!sourceDir || !isExistingDir(sourceDir)) {
    for (const rawDir of targetDirs || []) {
      failedCount += 1;
      results.push({
        target: rawDir,
        status: 'failed',
        backupPath: null,
        error: `SKILLS_SOURCE_MISSING: bundled skills source directory not found: ${sourceDir || '(empty)'}`,
        syncedSkills: [],
      });
    }
    return { ok: false, updatedCount, skippedCount, failedCount, results };
  }

  const sourceNames = listSkillNames(sourceDir);
  if (sourceNames.length === 0) {
    for (const rawDir of targetDirs || []) {
      failedCount += 1;
      results.push({
        target: rawDir,
        status: 'failed',
        backupPath: null,
        error: `SKILLS_SOURCE_EMPTY: no paperquay-* skills found in ${sourceDir}`,
        syncedSkills: [],
      });
    }
    return { ok: false, updatedCount, skippedCount, failedCount, results };
  }

  for (const rawTargetDir of targetDirs || []) {
    try {
      const { resolvedPath: targetDir, exists } = assertSafeSyncTargetPath(rawTargetDir, {
        expectKind: 'dir',
        allowedRoots,
        allowMissingTarget: createMissingDir,
        allowMissingParent: false,
      });

      if (!exists) {
        if (!createMissingDir) {
          throw new Error(`TARGET_DIR_MISSING: skills target directory does not exist: ${targetDir}`);
        }
        fs.mkdirSync(targetDir, { recursive: true });
      }

      // Reject if any target paperquay-* skill entry is a symlink (prevents symlink escape).
      const existingSkillNames = listSkillNames(targetDir);
      for (const name of [...new Set([...sourceNames, ...existingSkillNames])]) {
        const destPath = path.join(targetDir, name);
        try {
          const stat = fs.lstatSync(destPath);
          if (stat.isSymbolicLink()) {
            throw new Error(`SYMLINK_TARGET_FORBIDDEN: refusing to overwrite symbolic link skill ${destPath}`);
          }
          // Check read-only SKILL.md inside existing skill dir.
          const destSkillMd = path.join(destPath, 'SKILL.md');
          if (fs.existsSync(destSkillMd)) {
            assertFileWritable(destSkillMd);
          }
        } catch (error) {
          if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') continue;
          throw error;
        }
      }

      const diff = compareSkillsDirs({ sourceDir, targetDir, version });
      if (diff.strictInSync) {
        skippedCount += 1;
        results.push({
          target: targetDir,
          status: 'up-to-date',
          backupPath: null,
          error: null,
          syncedSkills: sourceNames,
        });
        continue;
      }

      const backupPath = createVerifiedSkillsBackupDir(targetDir, existingSkillNames, { now });

      const stageDir = path.join(
        targetDir,
        `.paperquay-skills-stage-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
      );
      fs.mkdirSync(stageDir, { recursive: true });
      const syncedAt = new Date(now).toISOString();

      try {
        // Stage all skills completely before touching live skill folders.
        for (const name of sourceNames) {
          const stagedSkillDir = path.join(stageDir, name);
          copyDirectoryVerified(path.join(sourceDir, name), stagedSkillDir);
          const metaPayload = `${JSON.stringify({
            name,
            version,
            source: `skills/${name}`,
            syncedAt,
          }, null, 2)}\n`;
          fs.writeFileSync(path.join(stagedSkillDir, SKILL_META_FILE), metaPayload, 'utf8');
        }

        // Swap each skill directory atomically with rollback if a rename fails midway.
        /** @type {Array<{ livePath: string; displacedPath: string | null }>} */
        const swapped = [];
        try {
          for (const name of sourceNames) {
            const livePath = path.join(targetDir, name);
            const stagedPath = path.join(stageDir, name);
            let displacedPath = null;
            if (fs.existsSync(livePath)) {
              displacedPath = path.join(stageDir, `.__old_${name}`);
              fs.renameSync(livePath, displacedPath);
            }
            fs.renameSync(stagedPath, livePath);
            swapped.push({ livePath, displacedPath });
          }
          for (const orphan of diff.orphaned) {
            const orphanPath = path.join(targetDir, orphan);
            if (fs.existsSync(orphanPath) && !fs.lstatSync(orphanPath).isSymbolicLink()) {
              fs.rmSync(orphanPath, { recursive: true, force: true });
            }
          }
        } catch (swapError) {
          for (const item of swapped.reverse()) {
            try {
              if (fs.existsSync(item.livePath)) fs.rmSync(item.livePath, { recursive: true, force: true });
              if (item.displacedPath && fs.existsSync(item.displacedPath)) {
                fs.renameSync(item.displacedPath, item.livePath);
              }
            } catch {}
          }
          throw swapError;
        }
      } finally {
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      }

      updatedCount += 1;
      results.push({
        target: targetDir,
        status: 'updated',
        backupPath,
        error: null,
        syncedSkills: sourceNames,
      });
    } catch (error) {
      failedCount += 1;
      results.push({
        target: rawTargetDir,
        status: 'failed',
        backupPath: null,
        error: error instanceof Error ? error.message : String(error),
        syncedSkills: [],
      });
    }
  }

  return {
    ok: failedCount === 0,
    updatedCount,
    skippedCount,
    failedCount,
    results,
  };
}

module.exports = {
  PAPERQUAY_MANAGED_ENV_KEYS,
  PAPERQUAY_USER_POLICY_ENV_KEYS,
  SKILL_META_FILE,
  SKILL_PREFIX,
  assertFileWritable,
  assertSafeSyncTargetPath,
  assertUserPolicyEnvPreserved,
  buildPromaDescription,
  compareCodepoint,
  compareSkillsDirs,
  computeConfigFingerprint,
  computeMcpClientConfigMutation,
  computeToolNamesHash,
  createVerifiedFileBackup,
  createVerifiedSkillsBackupDir,
  detectExternalMcpClients,
  detectLocalSkillTargets,
  diagnoseMcpClientEntry,
  diffToolNameSets,
  discoverExternalClientConfigPaths,
  findUserPolicyEnvKeys,
  formatBackupStamp,
  hasUnquotedChar,
  hashSkillDirectory,
  inspectCliEnvironment,
  inspectCliStatus,
  inspectMcpBundleManifest,
  inspectSkillsSyncStatus,
  isExternalClientInstalledOnDisk,
  listSkillNames,
  parseCodexPaperQuayEntry,
  parseTomlStringArray,
  parseTomlStringToken,
  previewMcpClientSyncAtomic,
  quoteToml,
  readPaperQuayConfigEntry,
  renderCodexPaperQuaySection,
  resolveBundledSkillsSourceDir,
  resolveTargetEnv,
  stripTomlComment,
  syncMcpClientConfigsAtomic,
  syncSkillsTargetsAtomic,
  updateCodexTomlPaperQuaySection,
  writeFileAtomically,
};
