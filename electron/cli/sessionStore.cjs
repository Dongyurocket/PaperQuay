'use strict';

/**
 * Stateful CLI Session Store for `pq session`, `@paper`/`@note`/`@cat`/`@matrix`
 * context alias expansion, and `--from-preview` token continuation.
 *
 * Cross-platform persistence guarantees:
 * - Atomic writes via same-directory temporary file + `fs.renameSync`
 *   (NEVER uses POSIX-only `fcntl`; safe on Windows, macOS, and Linux).
 * - Zero secrets: all persisted history entries, preview parameters, and
 *   labels are sanitized through `stripSensitiveMineruFields`.
 * - Multi-agent isolation via `--session <name>` / `PQ_SESSION=<name>`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  CLI_EXIT_CODES,
  createOperationError,
} = require('../core/operationCatalog.cjs');
const {
  stripSensitiveMineruFields,
} = require('../shared/mcpSecretGuard.cjs');

const SESSION_SCHEMA_VERSION = 1;
const DEFAULT_SESSION_NAME = 'default';
const PREVIEW_TTL_MS = 600_000;
const MAX_HISTORY_ENTRIES = 50;
const SESSIONS_DIR_NAME = '.cli-sessions';

/** @typedef {'paper' | 'note' | 'category' | 'matrix'} SessionPointerKind */
/** @typedef {'paper' | 'note' | 'category' | 'matrix' | 'preview' | 'all'} SessionClearTarget */
/** @typedef {'attachment' | 'delete' | 'normalize'} SessionPreviewKind */

/**
 * @typedef {{
 *   command: string;
 *   ok: boolean;
 *   exitCode: number;
 *   timestamp: string;
 *   summary?: string;
 * }} CliSessionHistoryEntry
 */

/**
 * @typedef {{
 *   id: string;
 *   kind: SessionPreviewKind;
 *   command: string;
 *   paperId?: string;
 *   paperIds?: string[];
 *   action?: string;
 *   previewVersion?: string;
 *   planHash?: string;
 *   expectedUpdatedAt?: number;
 *   params: Record<string, unknown>;
 *   createdAt: number;
 *   expiresAt: number;
 * }} CliSessionPreview
 */

/**
 * @typedef {{
 *   version: number;
 *   sessionName: string;
 *   updatedAt: string;
 *   activePaperId: string | null;
 *   activePaperTitle: string | null;
 *   activeNoteId: string | null;
 *   activeNoteTitle: string | null;
 *   activeCategoryId: string | null;
 *   activeMatrixId: string | null;
 *   lastPreview: CliSessionPreview | null;
 *   history: CliSessionHistoryEntry[];
 * }} CliSession
 */

/** @type {ReadonlySet<string>} */
const VALID_PREVIEW_KINDS = new Set(['attachment', 'delete', 'normalize']);

/**
 * @type {Readonly<Record<string, { field: 'activePaperId' | 'activeNoteId' | 'activeCategoryId' | 'activeMatrixId'; entityType: SessionPointerKind }>>}
 */
const SESSION_ALIAS_MAP = Object.freeze({
  '@paper': Object.freeze({ field: 'activePaperId', entityType: 'paper' }),
  '@note': Object.freeze({ field: 'activeNoteId', entityType: 'note' }),
  '@cat': Object.freeze({ field: 'activeCategoryId', entityType: 'category' }),
  '@category': Object.freeze({ field: 'activeCategoryId', entityType: 'category' }),
  '@matrix': Object.freeze({ field: 'activeMatrixId', entityType: 'matrix' }),
});

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Sanitize a string field to non-empty trimmed value or null, stripping secrets.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeOptionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const sanitized = stripSensitiveMineruFields(trimmed);
  return typeof sanitized === 'string' && sanitized.trim() ? sanitized.trim() : null;
}

/**
 * Sanitize a CLI session name into a safe single-segment filename token
 * restricted strictly to `[A-Za-z0-9._-]`.
 *
 * @param {unknown} name
 * @returns {string}
 */
function sanitizeSessionName(name) {
  if (typeof name !== 'string') return DEFAULT_SESSION_NAME;
  const trimmed = name.trim();
  if (!trimmed) return DEFAULT_SESSION_NAME;

  // Replace disallowed characters, prevent leading dots or path traversal segments.
  let safe = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_');
  safe = safe.replace(/^\.+/, '');
  safe = safe.slice(0, 64);

  if (!safe || safe === '.' || safe === '..') {
    return DEFAULT_SESSION_NAME;
  }
  return safe;
}

/**
 * Resolve the persistent JSON file path for a session inside `<dataDir>/.cli-sessions/`.
 *
 * @param {string} dataDir
 * @param {string} [sessionName]
 * @returns {string}
 */
function resolveSessionFilePath(dataDir, sessionName = DEFAULT_SESSION_NAME) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw createOperationError(
      'INVALID_ARGS',
      'Session storage requires a non-empty dataDir.',
      { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }
  const sanitizedName = sanitizeSessionName(sessionName);
  return path.join(path.resolve(dataDir.trim()), SESSIONS_DIR_NAME, `${sanitizedName}.json`);
}

/**
 * Create a fresh empty session object matching schema v1.
 *
 * @param {string} [sessionName]
 * @returns {CliSession}
 */
function createEmptySession(sessionName = DEFAULT_SESSION_NAME) {
  return {
    version: SESSION_SCHEMA_VERSION,
    sessionName: sanitizeSessionName(sessionName),
    updatedAt: new Date().toISOString(),
    activePaperId: null,
    activePaperTitle: null,
    activeNoteId: null,
    activeNoteTitle: null,
    activeCategoryId: null,
    activeMatrixId: null,
    lastPreview: null,
    history: [],
  };
}

/**
 * Normalize and sanitize a history entry.
 *
 * @param {unknown} raw
 * @returns {CliSessionHistoryEntry | null}
 */
function normalizeHistoryEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const command = normalizeOptionalString(raw.command);
  if (!command) return null;
  const exitCode = typeof raw.exitCode === 'number' && Number.isInteger(raw.exitCode)
    ? raw.exitCode
    : (raw.ok === false ? CLI_EXIT_CODES.ERROR : CLI_EXIT_CODES.OK);
  const ok = typeof raw.ok === 'boolean' ? raw.ok : exitCode === CLI_EXIT_CODES.OK;
  const timestamp = normalizeOptionalString(raw.timestamp) || new Date().toISOString();
  const summary = normalizeOptionalString(raw.summary);

  return {
    command,
    ok,
    exitCode,
    timestamp,
    ...(summary ? { summary } : {}),
  };
}

/**
 * Normalize and sanitize a `lastPreview` object.
 *
 * @param {unknown} raw
 * @returns {CliSessionPreview | null}
 */
function normalizePreviewRecord(raw) {
  if (!isPlainObject(raw)) return null;
  const rawKind = typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '';
  if (!VALID_PREVIEW_KINDS.has(rawKind)) return null;
  const kind = /** @type {SessionPreviewKind} */ (rawKind);

  const id = normalizeOptionalString(raw.id) || `prv_${crypto.randomBytes(6).toString('hex')}`;
  const command = normalizeOptionalString(raw.command) || `${kind} preview`;
  const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
    ? raw.createdAt
    : Date.now();
  const ttlMs = typeof raw.ttlMs === 'number' && Number.isFinite(raw.ttlMs) && raw.ttlMs > 0
    ? raw.ttlMs
    : PREVIEW_TTL_MS;
  const expiresAt = typeof raw.expiresAt === 'number' && Number.isFinite(raw.expiresAt)
    ? raw.expiresAt
    : createdAt + ttlMs;

  const paperId = normalizeOptionalString(raw.paperId);
  const paperIds = Array.isArray(raw.paperIds)
    ? raw.paperIds
      .map((item) => normalizeOptionalString(item))
      .filter(/** @returns {item is string} */ (item) => Boolean(item))
    : null;
  const action = normalizeOptionalString(raw.action);
  const previewVersion = normalizeOptionalString(raw.previewVersion);
  const planHash = normalizeOptionalString(raw.planHash);
  const expectedUpdatedAt = typeof raw.expectedUpdatedAt === 'number' && Number.isFinite(raw.expectedUpdatedAt)
    ? raw.expectedUpdatedAt
    : undefined;

  const rawParams = isPlainObject(raw.params) ? raw.params : {};
  const sanitizedParams = stripSensitiveMineruFields(rawParams);
  const params = isPlainObject(sanitizedParams) ? sanitizedParams : {};

  return {
    id,
    kind,
    command,
    ...(paperId ? { paperId } : {}),
    ...(paperIds && paperIds.length > 0 ? { paperIds } : {}),
    ...(action ? { action } : {}),
    ...(previewVersion ? { previewVersion } : {}),
    ...(planHash ? { planHash } : {}),
    ...(expectedUpdatedAt !== undefined ? { expectedUpdatedAt } : {}),
    params,
    createdAt,
    expiresAt,
  };
}

/**
 * Normalize and sanitize a full session document.
 *
 * @param {unknown} raw
 * @param {string} [fallbackName]
 * @returns {CliSession}
 */
function normalizeSessionDocument(raw, fallbackName = DEFAULT_SESSION_NAME) {
  const base = createEmptySession(fallbackName);
  if (!isPlainObject(raw)) return base;

  const sessionName = sanitizeSessionName(
    typeof raw.sessionName === 'string' && raw.sessionName.trim() ? raw.sessionName : fallbackName,
  );
  const updatedAt = normalizeOptionalString(raw.updatedAt) || base.updatedAt;
  const rawHistory = Array.isArray(raw.history) ? raw.history : [];
  /** @type {CliSessionHistoryEntry[]} */
  const history = [];
  for (const item of rawHistory) {
    const normalized = normalizeHistoryEntry(item);
    if (normalized) history.push(normalized);
  }
  const cappedHistory = history.length > MAX_HISTORY_ENTRIES
    ? history.slice(history.length - MAX_HISTORY_ENTRIES)
    : history;

  return {
    version: SESSION_SCHEMA_VERSION,
    sessionName,
    updatedAt,
    activePaperId: normalizeOptionalString(raw.activePaperId),
    activePaperTitle: normalizeOptionalString(raw.activePaperTitle),
    activeNoteId: normalizeOptionalString(raw.activeNoteId),
    activeNoteTitle: normalizeOptionalString(raw.activeNoteTitle),
    activeCategoryId: normalizeOptionalString(raw.activeCategoryId),
    activeMatrixId: normalizeOptionalString(raw.activeMatrixId),
    lastPreview: normalizePreviewRecord(raw.lastPreview),
    history: cappedHistory,
  };
}

/**
 * Load a CLI session from `<dataDir>/.cli-sessions/<sanitizedName>.json`.
 * Returns a fresh empty session when the file does not exist or cannot be parsed.
 *
 * @param {string} dataDir
 * @param {string} [sessionName]
 * @returns {CliSession}
 */
function loadCliSession(dataDir, sessionName = DEFAULT_SESSION_NAME) {
  const sanitizedName = sanitizeSessionName(sessionName);
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    return createEmptySession(sanitizedName);
  }
  const filePath = resolveSessionFilePath(dataDir, sanitizedName);
  try {
    const rawText = fs.readFileSync(filePath, 'utf8');
    if (!rawText.trim()) return createEmptySession(sanitizedName);
    const parsed = JSON.parse(rawText);
    return normalizeSessionDocument(parsed, sanitizedName);
  } catch {
    return createEmptySession(sanitizedName);
  }
}

/**
 * Atomically persist a CLI session via same-directory temp file + `fs.renameSync`.
 * Sanitizes all fields via `stripSensitiveMineruFields` so zero secrets hit disk.
 *
 * @param {string} dataDir
 * @param {Partial<CliSession> & { sessionName?: string }} session
 * @returns {CliSession}
 */
function saveCliSession(dataDir, session) {
  const normalized = normalizeSessionDocument(
    {
      ...(isPlainObject(session) ? session : {}),
      updatedAt: new Date().toISOString(),
    },
    isPlainObject(session) && typeof session.sessionName === 'string'
      ? session.sessionName
      : DEFAULT_SESSION_NAME,
  );
  const sanitized = /** @type {CliSession} */ (stripSensitiveMineruFields(normalized));
  const filePath = resolveSessionFilePath(dataDir, sanitized.sessionName);
  const dirPath = path.dirname(filePath);
  fs.mkdirSync(dirPath, { recursive: true });

  const tmpPath = path.join(
    dirPath,
    `.${sanitized.sessionName}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const payloadText = `${JSON.stringify(sanitized, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payloadText, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw error;
  }

  return sanitized;
}

/**
 * Normalize a pointer kind (`paper | note | category | cat | matrix`).
 * @param {unknown} kind
 * @returns {SessionPointerKind}
 */
function normalizePointerKind(kind) {
  const raw = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (raw === 'paper' || raw === 'note' || raw === 'category' || raw === 'matrix') {
    return raw;
  }
  if (raw === 'cat') return 'category';
  throw createOperationError(
    'INVALID_ARGS',
    `Invalid session pointer kind "${String(kind ?? '')}". Allowed: paper, note, category, matrix.`,
    { kind: String(kind ?? ''), exitCode: CLI_EXIT_CODES.INVALID_ARGS },
  );
}

/**
 * Bind an active entity pointer (`paper`, `note`, `category`, or `matrix`) in the session.
 *
 * @param {string} dataDir
 * @param {string} sessionName
 * @param {SessionPointerKind | 'cat'} kind
 * @param {string} id
 * @param {string | null} [label]
 * @returns {CliSession}
 */
function setSessionPointer(dataDir, sessionName, kind, id, label = null) {
  const normalizedKind = normalizePointerKind(kind);
  const normalizedId = normalizeOptionalString(id);
  if (!normalizedId) {
    throw createOperationError(
      'INVALID_ARGS',
      `Session pointer "${normalizedKind}" requires a non-empty ID.`,
      { kind: normalizedKind, exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }
  const normalizedLabel = normalizeOptionalString(label);
  const session = loadCliSession(dataDir, sessionName);

  if (normalizedKind === 'paper') {
    session.activePaperId = normalizedId;
    session.activePaperTitle = normalizedLabel;
  } else if (normalizedKind === 'note') {
    session.activeNoteId = normalizedId;
    session.activeNoteTitle = normalizedLabel;
  } else if (normalizedKind === 'category') {
    session.activeCategoryId = normalizedId;
  } else if (normalizedKind === 'matrix') {
    session.activeMatrixId = normalizedId;
  }

  return saveCliSession(dataDir, session);
}

/**
 * Clear one or all pointers/preview stored in a CLI session.
 *
 * @param {string} dataDir
 * @param {string} sessionName
 * @param {SessionClearTarget | 'cat'} [target]
 * @returns {CliSession}
 */
function clearSessionPointers(dataDir, sessionName, target = 'all') {
  const raw = typeof target === 'string' && target.trim() ? target.trim().toLowerCase() : 'all';
  const normalizedTarget = raw === 'cat' ? 'category' : raw;
  const allowed = new Set(['paper', 'note', 'category', 'matrix', 'preview', 'all']);
  if (!allowed.has(normalizedTarget)) {
    throw createOperationError(
      'INVALID_ARGS',
      `Invalid clear target "${String(target ?? '')}". Allowed: paper, note, category, matrix, preview, all.`,
      { target: String(target ?? ''), exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }

  const session = loadCliSession(dataDir, sessionName);
  if (normalizedTarget === 'all' || normalizedTarget === 'paper') {
    session.activePaperId = null;
    session.activePaperTitle = null;
  }
  if (normalizedTarget === 'all' || normalizedTarget === 'note') {
    session.activeNoteId = null;
    session.activeNoteTitle = null;
  }
  if (normalizedTarget === 'all' || normalizedTarget === 'category') {
    session.activeCategoryId = null;
  }
  if (normalizedTarget === 'all' || normalizedTarget === 'matrix') {
    session.activeMatrixId = null;
  }
  if (normalizedTarget === 'all' || normalizedTarget === 'preview') {
    session.lastPreview = null;
  }

  return saveCliSession(dataDir, session);
}

/**
 * Append a sanitized command execution record to session history (capped at 50 entries).
 *
 * @param {string} dataDir
 * @param {string} sessionName
 * @param {{ command: string; ok: boolean; exitCode: number; timestamp?: string; summary?: string }} entry
 * @returns {CliSession}
 */
function recordSessionHistory(dataDir, sessionName, entry) {
  const normalizedEntry = normalizeHistoryEntry(entry);
  if (!normalizedEntry) {
    throw createOperationError(
      'INVALID_ARGS',
      'Session history entry requires a non-empty command string.',
      { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }
  const session = loadCliSession(dataDir, sessionName);
  session.history.push(normalizedEntry);
  if (session.history.length > MAX_HISTORY_ENTRIES) {
    session.history = session.history.slice(session.history.length - MAX_HISTORY_ENTRIES);
  }
  return saveCliSession(dataDir, session);
}

/**
 * Record a `lastPreview` token snapshot in the session for `--from-preview` continuation.
 *
 * @param {string} dataDir
 * @param {string} sessionName
 * @param {{
 *   id?: string;
 *   kind: SessionPreviewKind;
 *   command: string;
 *   paperId?: string;
 *   paperIds?: string[];
 *   action?: string;
 *   previewVersion?: string;
 *   planHash?: string;
 *   expectedUpdatedAt?: number;
 *   params?: Record<string, unknown>;
 *   createdAt?: number;
 *   expiresAt?: number;
 *   ttlMs?: number;
 * }} previewSpec
 * @returns {CliSessionPreview}
 */
function recordSessionPreview(dataDir, sessionName, previewSpec) {
  const normalizedPreview = normalizePreviewRecord(previewSpec);
  if (!normalizedPreview) {
    throw createOperationError(
      'INVALID_ARGS',
      'Session preview requires a valid kind (attachment|delete|normalize).',
      { exitCode: CLI_EXIT_CODES.INVALID_ARGS },
    );
  }
  const session = loadCliSession(dataDir, sessionName);
  session.lastPreview = normalizedPreview;
  const saved = saveCliSession(dataDir, session);
  return /** @type {CliSessionPreview} */ (saved.lastPreview);
}

/**
 * Resolve `'last'` or an explicit preview ID from the session, enforcing TTL expiration.
 *
 * Throws:
 * - `PREVIEW_NOT_FOUND` (exitCode 2) when no preview exists or the explicit ID does not match.
 * - `PREVIEW_EXPIRED` when `now > expiresAt`.
 *
 * @param {string} dataDir
 * @param {string} sessionName
 * @param {string} [previewRef]
 * @param {{ now?: number }} [options]
 * @returns {CliSessionPreview}
 */
function resolveSessionPreview(dataDir, sessionName, previewRef = 'last', options = {}) {
  const ref = typeof previewRef === 'string' && previewRef.trim() ? previewRef.trim() : 'last';
  const session = loadCliSession(dataDir, sessionName);
  const preview = session.lastPreview;

  if (!preview) {
    throw createOperationError(
      'PREVIEW_NOT_FOUND',
      `No recorded preview found in session "${session.sessionName}".`,
      {
        sessionName: session.sessionName,
        previewRef: ref,
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      },
    );
  }

  if (ref !== 'last' && preview.id !== ref) {
    throw createOperationError(
      'PREVIEW_NOT_FOUND',
      `Preview "${ref}" was not found in session "${session.sessionName}".`,
      {
        sessionName: session.sessionName,
        previewRef: ref,
        availablePreviewId: preview.id,
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      },
    );
  }

  const now = typeof options.now === 'number' && Number.isFinite(options.now)
    ? options.now
    : Date.now();
  if (typeof preview.expiresAt === 'number' && now > preview.expiresAt) {
    throw createOperationError(
      'PREVIEW_EXPIRED',
      `Preview "${preview.id}" expired at ${new Date(preview.expiresAt).toISOString()}.`,
      {
        sessionName: session.sessionName,
        previewId: preview.id,
        kind: preview.kind,
        ...(preview.paperId ? { paperId: preview.paperId } : {}),
        ...(preview.action ? { action: preview.action } : {}),
      },
    );
  }

  return preview;
}

/**
 * Look up a session alias (`@paper`, `@note`, `@cat`, `@category`, `@matrix`)
 * and return the active entity ID or throw `SESSION_CONTEXT_EMPTY` (exitCode 2).
 *
 * @param {string} alias
 * @param {Partial<CliSession> | null | undefined} session
 * @returns {string}
 */
function resolveAliasOrThrow(alias, session) {
  const entry = SESSION_ALIAS_MAP[alias];
  const rawValue = session && isPlainObject(session) ? session[entry.field] : null;
  const resolved = typeof rawValue === 'string' && rawValue.trim() ? rawValue.trim() : '';
  if (!resolved) {
    throw createOperationError(
      'SESSION_CONTEXT_EMPTY',
      `Session alias "${alias}" is not bound. Run "pq session use ${entry.entityType} <id>" first.`,
      {
        alias,
        entityType: entry.entityType,
        sessionName: session && typeof session.sessionName === 'string'
          ? session.sessionName
          : DEFAULT_SESSION_NAME,
        exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      },
    );
  }
  return resolved;
}

/**
 * Expand exact `@paper`, `@note`, `@cat`, `@category`, and `@matrix` tokens
 * (including inline `--flag=@paper` values) into active session IDs.
 *
 * Does not mutate the input array and leaves `@file` references untouched.
 *
 * @param {readonly string[]} tokens
 * @param {Partial<CliSession> | null | undefined} session
 * @returns {string[]}
 */
function expandSessionAliasesInTokens(tokens, session) {
  if (!Array.isArray(tokens)) return [];
  /** @type {string[]} */
  const expanded = [];

  for (const rawToken of tokens) {
    const token = String(rawToken);
    if (Object.prototype.hasOwnProperty.call(SESSION_ALIAS_MAP, token)) {
      expanded.push(resolveAliasOrThrow(token, session));
      continue;
    }

    if (token.startsWith('-')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 0) {
        const valuePart = token.slice(eqIdx + 1);
        if (Object.prototype.hasOwnProperty.call(SESSION_ALIAS_MAP, valuePart)) {
          const resolvedId = resolveAliasOrThrow(valuePart, session);
          expanded.push(`${token.slice(0, eqIdx + 1)}${resolvedId}`);
          continue;
        }
      }
    }

    expanded.push(token);
  }

  return expanded;
}

module.exports = {
  DEFAULT_SESSION_NAME,
  MAX_HISTORY_ENTRIES,
  PREVIEW_TTL_MS,
  SESSION_SCHEMA_VERSION,
  clearSessionPointers,
  expandSessionAliasesInTokens,
  loadCliSession,
  recordSessionHistory,
  recordSessionPreview,
  resolveSessionFilePath,
  resolveSessionPreview,
  sanitizeSessionName,
  saveCliSession,
  setSessionPointer,
};
