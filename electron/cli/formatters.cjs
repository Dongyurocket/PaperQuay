'use strict';

/**
 * CLI Output Formatters & Sanitized Error Projection.
 *
 * Implements the `pq` CLI output modes (D7 & Agent-Native CLI contract):
 * 1. Human-readable terminal output (`auto`, `table`, `compact`)
 * 2. `--json`: single valid UTF-8 (strictly no BOM) JSON envelope to stdout
 * 3. `--raw`: unwrapped BOM-free JSON data payload to stdout
 * 4. `--jsonl`: streaming `started / progress / result / error` NDJSON events to stdout
 *    (diagnostics strictly to stderr)
 * 5. `--ids-only` / `--fields`: token-efficient pipeline projections
 * 6. `--help`: statically generated purely from Catalog `cliMeta` + `inputSchema`
 *    (NEVER reads config files, env settings, or secret statuses; zero MCP name leaks)
 */

const {
  CLI_EXIT_CODES,
  createProgressEvent,
  resolveCliExitCode,
} = require('../core/operationCatalog.cjs');
const {
  errorRecoveryHint,
  errorRetryable,
  suggestedCommandFor,
} = require('../core/errorHints.cjs');
const {
  getManageShorthandActions,
  rewriteMcpNamesToCli,
} = require('./describe.cjs');
const {
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
} = require('../shared/mcpSecretGuard.cjs');

/**
 * @typedef {{
 *   code: string;
 *   message: string;
 *   exitCode: number;
 *   retryable: boolean;
 *   hint?: string;
 *   suggestedCommand?: string;
 *   suggestions?: string[];
 *   details?: Record<string, unknown>;
 * }} SanitizedCliError
 */

/**
 * @typedef {{
 *   operationId?: string;
 *   command?: string;
 *   warnings?: string[];
 *   format?: string;
 * }} FormatMeta
 */

/** Primary collection array property names recognized by `--fields`, `--ids-only`, and table/compact views. */
const COLLECTION_KEYS = Object.freeze([
  'papers',
  'items',
  'notes',
  'results',
  'chunks',
  'commands',
  'entries',
  'categories',
  'sessions',
  'matrices',
  'bookmarks',
  'annotations',
  'aliases',
  'relations',
  'folders',
  'tags',
  'candidates',
  'jobs',
]);

/** Canonical ID field priority for `--ids-only` extraction. */
const ID_FIELD_CANDIDATES = Object.freeze([
  'id',
  'paperId',
  'noteId',
  'categoryId',
  'jobId',
  'sessionId',
  'matrixId',
  'bookmarkId',
  'annotationId',
  'folderId',
  'itemKey',
  'command',
]);

/** High-frequency commands that render cleanly as aligned tables / key-value panels by default. */
const TABLE_PREFERRED_COMMANDS = new Set([
  'paper search',
  'index status',
  'note search',
  'rag search',
  'category list',
  'doctor runtime',
  'doctor env',
  'doctor',
  'storage audit',
  'list-commands',
  'job status',
  'qa list',
  'matrix list',
  'view list',
  'note folders',
  'note tags',
  'note trash',
  'graph relations',
  'graph author-aliases',
  'mineru figures',
  'attachment history',
  'attachment candidates',
]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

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
 * Strip redundant leading `${code}:` prefix(es) from an error message without emptying it.
 * @param {string} message
 * @param {string} code
 * @returns {string}
 */
function stripLeadingErrorCode(message, code) {
  const raw = String(message ?? '').trim();
  const normalizedCode = String(code ?? '').trim();
  if (!raw || !normalizedCode) return raw;

  const escaped = normalizedCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^(?:${escaped}\\s*:\\s*)+`, 'i');
  const stripped = raw.replace(pattern, '').trim();
  return stripped || raw;
}

/**
 * Resolve canonical CLI exit code including MCP-specific and CLI-specific codes.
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
    code === 'INVALID_ARGS' ||
    code === 'INVALID_DESTINATION' ||
    code === 'UNKNOWN_COMMAND' ||
    code === 'UNKNOWN_GROUP' ||
    code === 'UNKNOWN_TOOL' ||
    code === 'SESSION_CONTEXT_EMPTY' ||
    code === 'PREVIEW_NOT_FOUND'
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
 * Extract a clean array of non-empty suggestion strings from error details or options.
 * @param {unknown} raw
 * @returns {string[]}
 */
function normalizeSuggestions(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Sanitize an error for external CLI output using `mcpSecretGuard.sanitizeErrorForExternal`
 * and attach its canonical `CLI_EXIT_CODES` exit code, `retryable`, `hint`,
 * optional `suggestedCommand`, and optional `suggestions`.
 *
 * Idempotent when called on an already-sanitized error object.
 *
 * @param {unknown} error
 * @param {{ suggestions?: string[]; details?: Record<string, unknown> }} [options]
 * @returns {SanitizedCliError}
 */
function sanitizeCliError(error, options = {}) {
  const base = sanitizeErrorForExternal(error);
  const exitCode = resolveExtendedCliExitCode(error);
  const resolvedExitCode = exitCode === CLI_EXIT_CODES.ERROR && base.code
    ? resolveExtendedCliExitCode(base.code)
    : exitCode;

  const rawErrorObj = isPlainObject(error) ? error : null;
  const mergedDetails = {
    ...(isPlainObject(base.details) ? base.details : {}),
    ...(isPlainObject(options.details) ? options.details : {}),
  };
  const hasMergedDetails = Object.keys(mergedDetails).length > 0;

  const suggestions = normalizeSuggestions(
    options.suggestions !== undefined
      ? options.suggestions
      : (mergedDetails.suggestions !== undefined
        ? mergedDetails.suggestions
        : rawErrorObj?.suggestions),
  );

  const retryable = typeof rawErrorObj?.retryable === 'boolean'
    ? rawErrorObj.retryable
    : errorRetryable(base.code);

  const hint = typeof rawErrorObj?.hint === 'string' && rawErrorObj.hint.trim()
    ? rawErrorObj.hint.trim()
    : errorRecoveryHint(base.code, { transport: 'cli', details: hasMergedDetails ? mergedDetails : undefined });

  const suggestedCommand = typeof rawErrorObj?.suggestedCommand === 'string' && rawErrorObj.suggestedCommand.trim()
    ? rawErrorObj.suggestedCommand.trim()
    : suggestedCommandFor(base.code, mergedDetails);

  return {
    code: base.code,
    message: base.message,
    exitCode: resolvedExitCode,
    retryable,
    ...(hint ? { hint } : {}),
    ...(suggestedCommand ? { suggestedCommand } : {}),
    ...(suggestions.length > 0 ? { suggestions } : {}),
    ...(base.details !== undefined ? { details: base.details } : {}),
  };
}

/**
 * Format a single valid UTF-8 (no BOM) JSON line.
 * @param {unknown} payload
 * @returns {string}
 */
function serializeJsonLine(payload) {
  return `${stripUtf8Bom(JSON.stringify(payload))}\n`;
}

/**
 * Format a `--json` success envelope (strictly BOM-free).
 * @param {unknown} data
 * @param {FormatMeta} [meta]
 * @returns {string}
 */
function formatJsonSuccess(data, meta = {}) {
  const sanitizedData = stripSensitiveMineruFields(data);
  const warnings = Array.isArray(meta.warnings) ? meta.warnings.filter((w) => typeof w === 'string' && w.trim()) : [];
  return serializeJsonLine({
    ok: true,
    ...(meta.operationId ? { operationId: meta.operationId } : {}),
    ...(meta.command ? { command: meta.command } : {}),
    data: sanitizedData,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}

/**
 * Format an unwrapped BOM-free raw JSON payload (`--raw` / `--format raw`).
 * @param {unknown} data
 * @returns {string}
 */
function formatRawJson(data) {
  const sanitizedData = stripSensitiveMineruFields(data);
  return serializeJsonLine(sanitizedData === undefined ? null : sanitizedData);
}

/**
 * Format a `--json` error envelope.
 * @param {unknown} error
 * @param {FormatMeta} [meta]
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
      retryable: err.retryable,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.suggestedCommand ? { suggestedCommand: err.suggestedCommand } : {}),
      ...(err.suggestions && err.suggestions.length > 0 ? { suggestions: err.suggestions } : {}),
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
 * Parse a `--fields` specification (comma-separated string or string array).
 * @param {string | readonly string[] | null | undefined} fields
 * @returns {string[]}
 */
function normalizeFieldList(fields) {
  if (!fields) return [];
  const raw = Array.isArray(fields) ? fields : String(fields).split(',');
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const part of raw) {
    if (typeof part !== 'string') continue;
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Read a top-level or dot-separated nested field value from an object.
 * @param {Record<string, unknown>} obj
 * @param {string} fieldPath
 * @returns {{ found: boolean; value: unknown }}
 */
function readFieldPath(obj, fieldPath) {
  if (Object.prototype.hasOwnProperty.call(obj, fieldPath)) {
    return { found: true, value: obj[fieldPath] };
  }
  if (!fieldPath.includes('.')) {
    return { found: false, value: undefined };
  }
  const segments = fieldPath.split('.').filter(Boolean);
  /** @type {unknown} */
  let current = obj;
  for (const seg of segments) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, seg)) {
      return { found: false, value: undefined };
    }
    current = current[seg];
  }
  return { found: true, value: current };
}

/**
 * Pick specified fields from a single record.
 * @param {unknown} item
 * @param {readonly string[]} fieldList
 * @returns {unknown}
 */
function pickObjectFields(item, fieldList) {
  if (!isPlainObject(item)) return item;
  /** @type {Record<string, unknown>} */
  const projected = {};
  for (const field of fieldList) {
    const res = readFieldPath(item, field);
    if (res.found) {
      projected[field] = res.value;
    }
  }
  return projected;
}

/**
 * Project specified fields on an object or on primary collection arrays
 * (`papers`, `items`, `notes`, `results`, `chunks`, `commands`, `entries`,
 * `categories`, `sessions`, `matrices`, `bookmarks`, `annotations`, `aliases`,
 * `relations`, `folders`, `tags`, `candidates`, `jobs`).
 *
 * Does not mutate the input object.
 *
 * @param {unknown} data
 * @param {string | readonly string[] | null | undefined} fields
 * @returns {unknown}
 */
function projectFields(data, fields) {
  const fieldList = normalizeFieldList(fields);
  if (fieldList.length === 0 || data === null || data === undefined) {
    return data;
  }

  if (Array.isArray(data)) {
    return data.map((item) => pickObjectFields(item, fieldList));
  }

  if (!isPlainObject(data)) {
    return data;
  }

  const matchedCollectionKeys = COLLECTION_KEYS.filter((key) => Array.isArray(data[key]));
  if (matchedCollectionKeys.length > 0) {
    /** @type {Record<string, unknown>} */
    const out = { ...data };
    for (const key of matchedCollectionKeys) {
      out[key] = /** @type {unknown[]} */ (data[key]).map((item) => pickObjectFields(item, fieldList));
    }
    return out;
  }

  return pickObjectFields(data, fieldList);
}

/**
 * Extract a single ID string from a record or primitive value.
 * @param {unknown} item
 * @returns {string}
 */
function extractIdFromItem(item) {
  if (typeof item === 'string') return item.trim();
  if (typeof item === 'number' && Number.isFinite(item)) return String(item);
  if (!isPlainObject(item)) return '';

  for (const key of ID_FIELD_CANDIDATES) {
    const val = item[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
    if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  }
  return '';
}

/**
 * Extract newline-delimited IDs from common PaperQuay response shapes.
 * Deduplicates while preserving encounter order for clean shell piping.
 *
 * @param {unknown} data
 * @returns {string}
 */
function extractIds(data) {
  const sanitized = stripSensitiveMineruFields(data);
  if (sanitized === null || sanitized === undefined) return '';

  /** @type {string[]} */
  const ids = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /** @param {string} id */
  const pushId = (id) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };

  if (Array.isArray(sanitized)) {
    for (const item of sanitized) {
      pushId(extractIdFromItem(item));
    }
  } else if (isPlainObject(sanitized)) {
    const primaryKey = COLLECTION_KEYS.find((key) => Array.isArray(sanitized[key]));
    if (primaryKey) {
      for (const item of /** @type {unknown[]} */ (sanitized[primaryKey])) {
        pushId(extractIdFromItem(item));
      }
    } else {
      pushId(extractIdFromItem(sanitized));
    }
  } else {
    pushId(extractIdFromItem(sanitized));
  }

  return ids.length > 0 ? `${ids.join('\n')}\n` : '';
}

/**
 * Measure serialized UTF-8 byte length of an output payload without mutating it.
 * If it exceeds `maxBytes` (default 128 KiB), returns a non-mutating advisory warning.
 *
 * @param {unknown} data
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ bytes: number; exceeded: boolean; warning?: string }}
 */
function applyPayloadSizeGuard(data, options = {}) {
  const maxBytes = typeof options.maxBytes === 'number' && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : 131072;

  const sanitized = stripSensitiveMineruFields(data);
  const serialized = JSON.stringify(sanitized === undefined ? null : sanitized) || '';
  const bytes = Buffer.byteLength(serialized, 'utf8');

  if (bytes > maxBytes) {
    return {
      bytes,
      exceeded: true,
      warning: `Output payload is ${bytes} bytes (exceeds soft limit of ${maxBytes} bytes). Narrow output with --fields, --ids-only, --limit, or --no-content-json.`,
    };
  }
  return { bytes, exceeded: false };
}

/**
 * Collapse whitespace and truncate a cell string for aligned ASCII table output.
 * @param {unknown} value
 * @param {number} [maxLen]
 * @returns {string}
 */
function formatCell(value, maxLen = 56) {
  if (value === null || value === undefined) return '-';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(3);
  }
  let text;
  if (Array.isArray(value)) {
    text = value.map((v) => (typeof v === 'object' && v !== null ? '[obj]' : String(v))).join(', ');
  } else if (typeof value === 'object') {
    const keys = Object.keys(value);
    text = `{${keys.slice(0, 3).join(', ')}${keys.length > 3 ? ', ...' : ''}}`;
  } else {
    text = String(value);
  }
  const singleLine = text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!singleLine) return '-';
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 3))}...`;
}

/**
 * Render an aligned pure-ASCII table (NO_COLOR & Windows PowerShell safe).
 * @param {readonly string[]} headers
 * @param {readonly (readonly string[])[]} rows
 * @returns {string[]}
 */
function renderAsciiTable(headers, rows) {
  const widths = headers.map((h, idx) => {
    let maxW = h.length;
    for (const row of rows) {
      const len = (row[idx] || '').length;
      if (len > maxW) maxW = len;
    }
    return maxW;
  });

  /** @param {readonly string[]} cols */
  const formatRow = (cols) => cols
    .map((col, idx) => (idx === cols.length - 1 ? col : col.padEnd(widths[idx])))
    .join('  ')
    .trimEnd();

  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  return [
    formatRow(headers),
    sep,
    ...rows.map(formatRow),
  ];
}

/**
 * Render a clean key-value summary panel for an object.
 * @param {Record<string, unknown>} obj
 * @param {string} [title]
 * @returns {string}
 */
function renderKeyValueSummary(obj, title = '') {
  /** @type {string[]} */
  const lines = [];
  if (title) {
    lines.push(title);
  }
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    lines.push('(empty)');
    return `${lines.join('\n')}\n`;
  }

  const labelWidth = Math.min(28, Math.max(10, ...entries.map(([k]) => k.length)));
  for (const [key, value] of entries) {
    const label = key.padEnd(labelWidth);
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${label} : []`);
      } else if (value.every((v) => typeof v !== 'object' || v === null)) {
        lines.push(`${label} : ${formatCell(value, 72)}`);
      } else {
        lines.push(`${label} : ${value.length} item(s)`);
      }
    } else if (isPlainObject(value)) {
      const nestedEntries = Object.entries(value);
      const scalarPairs = nestedEntries
        .filter(([, v]) => v === null || typeof v !== 'object')
        .slice(0, 6)
        .map(([nk, nv]) => `${nk}=${formatCell(nv, 28)}`);
      if (scalarPairs.length > 0) {
        const suffix = nestedEntries.length > scalarPairs.length ? ', ...' : '';
        lines.push(`${label} : ${scalarPairs.join(', ')}${suffix}`);
      } else {
        lines.push(`${label} : ${nestedEntries.length} key(s)`);
      }
    } else {
      lines.push(`${label} : ${formatCell(value, 80)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Select column definitions for a collection array in `formatTableResult`.
 * @param {string} collectionKey
 * @param {readonly Record<string, any>[]} items
 * @param {string} command
 * @returns {Array<{ header: string; get: (row: Record<string, any>) => string }>}
 */
function selectTableColumns(collectionKey, items, command) {
  const sample = items[0] || {};
  const cmd = String(command || '').toLowerCase();

  if (cmd === 'paper search' || collectionKey === 'papers') {
    return [
      { header: 'ID', get: (r) => formatCell(r.id ?? r.paperId, 24) },
      { header: 'YEAR', get: (r) => formatCell(r.year ?? r.publicationYear, 6) },
      { header: 'RAG', get: (r) => formatCell(r.ragIndexStatus ?? r.ragStatus ?? r.ragEnabled, 12) },
      { header: 'TITLE', get: (r) => formatCell(r.title ?? r.name, 60) },
    ];
  }

  if (cmd === 'index status' || Object.prototype.hasOwnProperty.call(sample, 'ragIndexStatus')) {
    return [
      { header: 'PAPER_ID', get: (r) => formatCell(r.paperId ?? r.id, 24) },
      { header: 'STATUS', get: (r) => formatCell(r.ragIndexStatus ?? r.status ?? r.indexStatus, 14) },
      { header: 'CHUNKS', get: (r) => formatCell(r.chunkCount ?? r.chunks ?? r.indexedChunks, 8) },
      { header: 'TITLE', get: (r) => formatCell(r.title ?? r.paperTitle, 52) },
    ];
  }

  if (cmd === 'note search' || collectionKey === 'notes') {
    return [
      { header: 'ID', get: (r) => formatCell(r.id ?? r.noteId, 24) },
      { header: 'PAPER_ID', get: (r) => formatCell(r.paperId, 22) },
      { header: 'UPDATED', get: (r) => formatCell(r.updatedAt, 20) },
      { header: 'TITLE', get: (r) => formatCell(r.title, 52) },
    ];
  }

  if (cmd === 'rag search' || collectionKey === 'chunks' || (collectionKey === 'results' && Object.prototype.hasOwnProperty.call(sample, 'score'))) {
    return [
      { header: 'PAPER_ID', get: (r) => formatCell(r.paperId ?? r.id, 22) },
      { header: 'PAGE', get: (r) => formatCell(r.pageNumber ?? r.pageIndex ?? r.page, 6) },
      { header: 'SCORE', get: (r) => formatCell(r.score ?? r.rerankScore, 8) },
      { header: 'SNIPPET', get: (r) => formatCell(r.snippet ?? r.text ?? r.content ?? r.title, 58) },
    ];
  }

  if (cmd === 'category list' || collectionKey === 'categories') {
    return [
      { header: 'ID', get: (r) => formatCell(r.id ?? r.categoryId, 24) },
      { header: 'PARENT', get: (r) => formatCell(r.parentId, 20) },
      { header: 'PAPERS', get: (r) => formatCell(r.paperCount ?? r.count, 8) },
      { header: 'NAME', get: (r) => formatCell(r.name ?? r.title, 44) },
    ];
  }

  if (cmd === 'list-commands' || collectionKey === 'commands') {
    return [
      { header: 'COMMAND', get: (r) => formatCell(r.command, 30) },
      { header: 'MODE', get: (r) => (r.readOnly ? 'RO' : `W:${r.writeClass || 'A'}`) },
      { header: 'STREAM', get: (r) => (r.supportsJsonl ? 'jsonl' : '-') },
      { header: 'SUMMARY', get: (r) => formatCell(r.summary, 56) },
    ];
  }

  if (cmd === 'job status' || collectionKey === 'jobs') {
    return [
      { header: 'JOB_ID', get: (r) => formatCell(r.jobId ?? r.id, 24) },
      { header: 'STATUS', get: (r) => formatCell(r.status, 12) },
      { header: 'PHASE', get: (r) => formatCell(r.phase ?? r.kind, 16) },
      { header: 'PROGRESS', get: (r) => (r.total !== undefined ? `${r.completed ?? 0}/${r.total}` : formatCell(r.completed, 10)) },
    ];
  }

  // Generic object array: pick up to 5 informative scalar columns.
  const preferredOrder = ['id', 'paperId', 'noteId', 'jobId', 'command', 'name', 'title', 'status', 'type', 'kind', 'count', 'year', 'updatedAt'];
  const allKeys = Object.keys(sample).filter((k) => {
    const val = sample[k];
    return val === null || val === undefined || typeof val !== 'object';
  });
  const sortedKeys = [
    ...preferredOrder.filter((k) => allKeys.includes(k)),
    ...allKeys.filter((k) => !preferredOrder.includes(k)),
  ].slice(0, 5);

  if (sortedKeys.length === 0) {
    return [{ header: 'VALUE', get: (r) => formatCell(r, 72) }];
  }
  return sortedKeys.map((k) => ({
    header: k.toUpperCase(),
    get: (r) => formatCell(r[k], sortedKeys.length <= 2 ? 64 : 36),
  }));
}

/**
 * Format data as a clean ASCII-safe aligned table or key-value summary.
 * Always ASCII-safe (no ANSI escapes when `NO_COLOR` / `PQ_NO_COLOR` or in general).
 *
 * @param {unknown} data
 * @param {FormatMeta} [meta]
 * @returns {string}
 */
function formatTableResult(data, meta = {}) {
  const sanitized = stripSensitiveMineruFields(data);
  if (typeof sanitized === 'string') {
    return sanitized.endsWith('\n') ? sanitized : `${sanitized}\n`;
  }
  if (sanitized === null || sanitized === undefined) {
    return meta.command ? `${meta.command}: ok\n` : 'ok\n';
  }

  if (Array.isArray(sanitized)) {
    if (sanitized.length === 0) return '(0 items)\n';
    if (!sanitized.every((item) => isPlainObject(item))) {
      return `${sanitized.map((item) => formatCell(item, 80)).join('\n')}\n`;
    }
    const cols = selectTableColumns('', sanitized, meta.command || '');
    const tableLines = renderAsciiTable(
      cols.map((c) => c.header),
      sanitized.map((row) => cols.map((c) => c.get(row))),
    );
    return `${tableLines.join('\n')}\n`;
  }

  if (!isPlainObject(sanitized)) {
    return `${String(sanitized)}\n`;
  }

  const collectionKey = COLLECTION_KEYS.find((key) => Array.isArray(sanitized[key]));
  if (collectionKey) {
    const rawItems = /** @type {unknown[]} */ (sanitized[collectionKey]);
    if (rawItems.length === 0) {
      const total = typeof sanitized.total === 'number' ? ` (total: ${sanitized.total})` : '';
      return `No ${collectionKey} found${total}.\n`;
    }
    if (rawItems.every((item) => isPlainObject(item))) {
      const objItems = /** @type {Record<string, any>[]} */ (rawItems);
      const cols = selectTableColumns(collectionKey, objItems, meta.command || '');
      const lines = renderAsciiTable(
        cols.map((c) => c.header),
        objItems.map((row) => cols.map((c) => c.get(row))),
      );
      const footerParts = [`Showing ${objItems.length} ${collectionKey}`];
      if (typeof sanitized.total === 'number' && sanitized.total !== objItems.length) {
        footerParts.push(`of ${sanitized.total}`);
      }
      if (sanitized.hasMore === true) {
        footerParts.push('(more available)');
      }
      lines.push('');
      lines.push(footerParts.join(' '));
      return `${lines.join('\n')}\n`;
    }
  }

  const header = meta.command ? `[${meta.command}]` : '';
  return renderKeyValueSummary(sanitized, header);
}

/**
 * Format a concise, token-efficient human-readable summary (NOT a bloated JSON dump).
 *
 * @param {unknown} data
 * @param {FormatMeta} [meta]
 * @returns {string}
 */
function formatCompactResult(data, meta = {}) {
  const sanitized = stripSensitiveMineruFields(data);
  if (typeof sanitized === 'string') {
    return sanitized.endsWith('\n') ? sanitized : `${sanitized}\n`;
  }
  if (sanitized === null || sanitized === undefined) {
    return meta.command ? `${meta.command}: ok\n` : 'ok\n';
  }

  if (Array.isArray(sanitized)) {
    if (sanitized.length === 0) return '(0 items)\n';
    const lines = sanitized.map((item) => {
      if (!isPlainObject(item)) return `- ${formatCell(item, 80)}`;
      const id = extractIdFromItem(item);
      const label = item.title ?? item.name ?? item.summary ?? item.status ?? item.snippet ?? '';
      const parts = [id, label ? formatCell(label, 68) : ''].filter(Boolean);
      return `- ${parts.length > 0 ? parts.join(' | ') : formatCell(item, 80)}`;
    });
    return `${lines.join('\n')}\n`;
  }

  if (!isPlainObject(sanitized)) {
    return `${String(sanitized)}\n`;
  }

  const collectionKey = COLLECTION_KEYS.find((key) => Array.isArray(sanitized[key]));
  if (collectionKey) {
    const items = /** @type {unknown[]} */ (sanitized[collectionKey]);
    const totalSuffix = typeof sanitized.total === 'number' && sanitized.total !== items.length
      ? ` (total: ${sanitized.total})`
      : '';
    const lines = [`${collectionKey}: ${items.length}${totalSuffix}`];
    for (const item of items) {
      if (!isPlainObject(item)) {
        lines.push(`- ${formatCell(item, 80)}`);
        continue;
      }
      const id = extractIdFromItem(item);
      const primary = item.title ?? item.name ?? item.summary ?? item.snippet ?? item.text ?? '';
      const metaTags = [];
      if (item.year) metaTags.push(String(item.year));
      if (item.ragIndexStatus) metaTags.push(`rag:${item.ragIndexStatus}`);
      if (item.status && item.status !== primary) metaTags.push(String(item.status));
      if (typeof item.score === 'number') metaTags.push(`score:${item.score.toFixed(3)}`);
      const tagStr = metaTags.length > 0 ? ` [${metaTags.join(', ')}]` : '';
      const head = [id, primary ? formatCell(primary, 64) : ''].filter(Boolean).join(' | ');
      lines.push(`- ${head || formatCell(item, 72)}${tagStr}`);
    }
    return `${lines.join('\n')}\n`;
  }

  return renderKeyValueSummary(sanitized, meta.command ? `${meta.command}:` : '');
}

/**
 * Format a human-readable result for terminal display.
 * Supports explicit `meta.format` (`table | compact | raw | json | auto`) and
 * defaults to aligned table for high-frequency list/diagnostic commands or compact summary otherwise.
 *
 * @param {unknown} data
 * @param {FormatMeta} [meta]
 * @returns {string}
 */
function formatHumanResult(data, meta = {}) {
  const mode = typeof meta.format === 'string' ? meta.format.trim().toLowerCase() : 'auto';
  if (mode === 'json') return formatJsonSuccess(data, meta);
  if (mode === 'raw') return formatRawJson(data);
  if (mode === 'table') return formatTableResult(data, meta);
  if (mode === 'compact') return formatCompactResult(data, meta);

  const cmd = String(meta.command || '').trim().toLowerCase();
  if (cmd && TABLE_PREFERRED_COMMANDS.has(cmd)) {
    return formatTableResult(data, meta);
  }
  return formatCompactResult(data, meta);
}

/**
 * Format a human-readable error message (written to stderr).
 * Strips duplicate leading `${code}:` prefix and displays actionable recovery hints,
 * suggested commands, and Levenshtein typo suggestions when present.
 *
 * @param {unknown} error
 * @returns {string}
 */
function formatHumanError(error) {
  const sanitized = sanitizeCliError(error);
  const cleanMessage = stripLeadingErrorCode(sanitized.message, sanitized.code);
  const lines = [`Error [${sanitized.code}] (exit ${sanitized.exitCode}): ${cleanMessage}`];

  if (sanitized.hint) {
    lines.push(`Hint: ${sanitized.hint}`);
  }
  if (sanitized.suggestedCommand) {
    lines.push(`Suggested: ${sanitized.suggestedCommand}`);
  }
  if (Array.isArray(sanitized.suggestions) && sanitized.suggestions.length > 0) {
    lines.push(`Did you mean: ${sanitized.suggestions.join(', ')}`);
  }

  if (sanitized.details && Object.keys(sanitized.details).length > 0) {
    const restDetails = { ...sanitized.details };
    if (Array.isArray(sanitized.suggestions) && sanitized.suggestions.length > 0) {
      delete restDetails.suggestions;
    }
    if (Object.keys(restDetails).length > 0) {
      lines.push(`Details: ${JSON.stringify(restDetails)}`);
    }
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
    '  pq describe <group> <action> --json',
    '  pq list-commands [--group <group>] [--read-only | --write-only] [--json]',
    '  pq capabilities [--profile full|core] [--json]',
    '  pq repl [--session <name>] [--json]',
    '  pq session <status|use|clear|history> [args...]',
    '  pq doctor [env|runtime] [--json]',
    '  pq setup <path|shim> [options]',
    '',
    'Global Options:',
    '  --data-dir <dir>         Override PaperQuay data directory',
    '  --input-json <json|@f|-> Pass operation parameters as JSON, @file, or stdin (--input-json -)',
    '  --allow-parallel         Allow parallel writes while PaperQuay desktop is running',
    '  --password-stdin         Read backup password from stdin (backup export only)',
    '  --format <mode>          Output format: auto|table|compact|json|jsonl|raw',
    '  --fields <f1,f2,...>     Project specific fields on results to reduce output size',
    '  --ids-only               Output newline-delimited IDs only (ideal for shell piping)',
    '  --raw                    Output unwrapped BOM-free JSON data payload',
    '  --json                   Output a single UTF-8 (no BOM) JSON envelope to stdout',
    '  --jsonl                  Stream started/progress/result/error NDJSON events to stdout',
    '  -h, --help               Show static help generated from the Operation Catalog',
    '  -v, --version            Show CLI version',
    '',
    'Environment:',
    '  PQ_DEFAULT_FORMAT        Default output format (json|compact|table|raw) when no flag is given',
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
  lines.push('Run "pq repl" for interactive stateful session.');
  return `${lines.join('\n')}\n`;
}

/**
 * Generate static group `--help` purely from Catalog metadata (ZERO dynamic settings or secret reads).
 * Scrubs all MCP tool names and lists expanded `manage` shorthand actions for discoverability.
 *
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

  /** @type {Array<{ shorthand: string; modeTag: string; summary: string }>} */
  const shorthands = [];

  for (const op of ops) {
    const action = op.cliMeta.path.slice(1).join(' ');
    const modeTag = op.readOnly ? '[RO]' : `[W:${op.writeClass}]`;
    const streamTag = op.cliMeta.supportsJsonl ? ' [jsonl]' : '';
    const scrubbedSummary = rewriteMcpNamesToCli(op.cliMeta.summary, catalog);
    lines.push(`  ${action.padEnd(22)} ${modeTag}${streamTag} ${scrubbedSummary}`);

    for (const item of getManageShorthandActions(op)) {
      shorthands.push({
        shorthand: item.shorthand,
        modeTag,
        summary: item.summary,
      });
    }
  }

  if (shorthands.length > 0) {
    lines.push('');
    lines.push('Shorthand Actions:');
    for (const item of shorthands) {
      lines.push(`  ${item.shorthand.padEnd(22)} ${item.modeTag} ${item.summary}`);
    }
  }

  lines.push('');
  lines.push(`Run "pq ${groupName} <action> --help" or "pq describe ${groupName} <action> --json" for schema details.`);
  return `${lines.join('\n')}\n`;
}

/**
 * Generate static command `--help` purely from `cliMeta` + `inputSchema`
 * (NEVER reads dynamic settings or secret status; scrubs all MCP tool names).
 *
 * @param {import('../core/operationCatalog.cjs').NormalizedOperationDefinition} op
 * @param {{
 *   catalog?: import('../core/operationCatalog.cjs').OperationCatalog | readonly import('../core/operationCatalog.cjs').NormalizedOperationDefinition[];
 *   presetInput?: Record<string, unknown>;
 *   resolvedPath?: readonly string[];
 * }} [options]
 * @returns {string}
 */
function formatOperationHelp(op, options = {}) {
  const catalog = options.catalog;
  const presetInput = isPlainObject(options.presetInput) ? options.presetInput : {};
  const presetKeys = new Set(Object.keys(presetInput));
  const pathParts = Array.isArray(options.resolvedPath) && options.resolvedPath.length > 0
    ? options.resolvedPath.map((s) => String(s))
    : [...op.cliMeta.path];
  const cmdPath = pathParts.join(' ');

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

  const scrubbedSummary = rewriteMcpNamesToCli(op.cliMeta.summary, catalog);
  const lines = [
    usageLine,
    '',
    scrubbedSummary,
    '',
    `Operation ID: ${op.operationId}`,
    `Mode:         ${op.readOnly ? 'Read-Only' : `Write (Class ${op.writeClass})`}`,
    `Streaming:    ${op.cliMeta.supportsJsonl ? 'Supports --jsonl progress events' : 'Single result (supports --json and --jsonl envelope)'}`,
  ];

  if (typeof presetInput.action === 'string' && presetInput.action.trim()) {
    lines.push(`Preset:       action=${presetInput.action.trim()} (shorthand for "pq ${op.cliMeta.path.join(' ')}")`);
  }

  if (positionals.length > 0) {
    lines.push('');
    lines.push('Positionals:');
    for (const pos of positionals) {
      const label = pos.variadic ? `${pos.name}...` : pos.name;
      const req = pos.required ? ' (required)' : '';
      const desc = pos.description ? `  ${rewriteMcpNamesToCli(pos.description, catalog)}` : '';
      lines.push(`  ${label.padEnd(18)}${req}${desc}`);
    }
  }

  const properties = op.inputSchema && typeof op.inputSchema === 'object' && !Array.isArray(op.inputSchema)
    ? /** @type {Record<string, Record<string, unknown>>} */ (op.inputSchema.properties || {})
    : {};
  const requiredSet = new Set(Array.isArray(op.inputSchema?.required) ? op.inputSchema.required : []);
  const rawFlags = Array.isArray(op.cliMeta.flags) ? op.cliMeta.flags : [];
  const visibleFlags = rawFlags.filter((rawFlag) => {
    if (!rawFlag || typeof rawFlag !== 'object') return false;
    const paramName = typeof /** @type {Record<string, any>} */ (rawFlag).paramName === 'string'
      ? /** @type {Record<string, any>} */ (rawFlag).paramName
      : '';
    return !(paramName && presetKeys.has(paramName));
  });

  lines.push('');
  lines.push('Options:');
  if (visibleFlags.length === 0) {
    lines.push('  (no operation-specific flags)');
  } else {
    for (const rawFlag of visibleFlags) {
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
      const rawDesc = typeof flag.description === 'string'
        ? flag.description
        : (typeof propSchema.description === 'string' ? propSchema.description : '');
      const desc = rewriteMcpNamesToCli(rawDesc, catalog);
      const metaSuffix = tags.length > 0 ? ` [${tags.join('; ')}]` : '';
      lines.push(`  ${flagDisplay.padEnd(28)} ${desc}${metaSuffix}`.trimEnd());
    }
  }

  if (op.operationId === 'mineru.figure' || op.mcpMeta.name === 'read_paper_figure') {
    lines.push('');
    lines.push('CLI Figure Output Options:');
    lines.push('  -o, --out <file>             Copy figure image bytes to destination file');
    lines.push('  --include-base64             Include raw base64 image payload in JSON output (omitted by default)');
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
  lines.push('  --input-json <json|@file|->  Provide parameters as JSON object, @file, or stdin');
  if (!op.readOnly) {
    lines.push('  --allow-parallel             Allow parallel write while desktop app is running');
  }
  lines.push('  --format <mode>              Output format: auto|table|compact|json|jsonl|raw');
  lines.push('  --fields <f1,f2,...>         Project fields on output payload');
  lines.push('  --ids-only | --raw           Pipeline-friendly IDs or unwrapped JSON output');
  lines.push('  --json | --jsonl             Structured output mode');
  lines.push('  -h, --help                   Show this static help');

  return `${lines.join('\n')}\n`;
}

/**
 * Format `pq list-commands` human-readable table with MCP tool names scrubbed.
 * @param {Array<{ command: string; operationId: string; readOnly: boolean; writeClass: string; supportsJsonl: boolean; summary: string }>} entries
 * @param {{ catalog?: import('../core/operationCatalog.cjs').OperationCatalog | readonly import('../core/operationCatalog.cjs').NormalizedOperationDefinition[] }} [options]
 * @returns {string}
 */
function formatHumanCommandList(entries, options = {}) {
  const lines = [`Available commands (${entries.length}):`, ''];
  for (const entry of entries) {
    const modeTag = entry.readOnly ? 'RO   ' : `W:${entry.writeClass}  `;
    const streamTag = entry.supportsJsonl ? 'jsonl' : '     ';
    const summary = rewriteMcpNamesToCli(entry.summary, options.catalog);
    lines.push(`  ${entry.command.padEnd(32)} ${modeTag} ${streamTag} ${summary}`);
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
  applyPayloadSizeGuard,
  extractIds,
  formatCompactResult,
  formatGroupHelp,
  formatHumanCapabilities,
  formatHumanCommandList,
  formatHumanError,
  formatHumanResult,
  formatJsonError,
  formatJsonSuccess,
  formatJsonlEvent,
  formatOperationHelp,
  formatRawJson,
  formatRootHelp,
  formatTableResult,
  projectFields,
  resolveExtendedCliExitCode,
  sanitizeCliError,
  stripUtf8Bom,
};
