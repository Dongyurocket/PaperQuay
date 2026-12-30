'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const { createOperationError } = require('../core/operationCatalog.cjs');

/**
 * Shared cross-process SQLite job lease + monotonic fencing token + RAG index
 * intent state machine for Desktop, MCP, and `pq` CLI.
 *
 * Guarantees:
 * 1. All writes use short `BEGIN IMMEDIATE` transactions (or `SAVEPOINT` if
 *    nested inside an already-open transaction) and safe `UPSERT`
 *    (`ON CONFLICT ... DO UPDATE`), never `INSERT OR REPLACE`.
 * 2. `fencing_token` is strictly monotonically increasing per `lease_key` across
 *    release, expiration, and process restarts; `rag.sqlite` write transactions
 *    verify `assertFencingToken` before committing.
 * 3. `rag_index_intents` enforces strict state transitions:
 *    `reserved -> prepared -> rag_committed -> completed` plus terminal states
 *    `failed | cancelled | expired | needs_attention`, rejecting illegal jumps.
 * 4. `reconcileStaleIntents(db, nowMs)` idempotently reconciles abandoned
 *    intents after crashes or expired leases.
 */

const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_INTENT_TTL_MS = 120_000;

/** @typedef {'reserved' | 'prepared' | 'rag_committed' | 'completed' | 'failed' | 'cancelled' | 'expired' | 'needs_attention'} IndexIntentStatus */

const ACTIVE_INTENT_STATUSES = Object.freeze(
  /** @type {readonly IndexIntentStatus[]} */ (['reserved', 'prepared', 'rag_committed']),
);

const TERMINAL_INTENT_STATUSES = Object.freeze(
  /** @type {readonly IndexIntentStatus[]} */ (['completed', 'failed', 'cancelled', 'expired', 'needs_attention']),
);

const ALL_INTENT_STATUSES = Object.freeze(
  /** @type {readonly IndexIntentStatus[]} */ ([...ACTIVE_INTENT_STATUSES, ...TERMINAL_INTENT_STATUSES]),
);

/** @type {Readonly<Record<IndexIntentStatus, readonly IndexIntentStatus[]>>} */
const ALLOWED_INTENT_TRANSITIONS = Object.freeze({
  reserved: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ (['prepared', 'failed', 'cancelled', 'expired', 'needs_attention'])),
  prepared: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ (['rag_committed', 'failed', 'cancelled', 'expired', 'needs_attention'])),
  rag_committed: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ (['completed', 'failed', 'cancelled', 'expired', 'needs_attention'])),
  completed: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ ([])),
  failed: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ ([])),
  cancelled: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ ([])),
  expired: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ ([])),
  needs_attention: Object.freeze(/** @type {readonly IndexIntentStatus[]} */ ([])),
});

let savepointCounter = 0;

/**
 * Execute a short serialized SQLite write transaction.
 * Uses `BEGIN IMMEDIATE` at top level and a `SAVEPOINT` if already inside a transaction.
 *
 * @template T
 * @param {any} db
 * @param {() => T} callback
 * @returns {T}
 */
function runImmediateTransaction(db, callback) {
  const inTransaction = Boolean(db && db.isTransaction === true);
  if (inTransaction) {
    savepointCounter += 1;
    const sp = `pq_lease_sp_${savepointCounter}`;
    db.exec(`SAVEPOINT ${sp}`);
    try {
      const result = callback();
      db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {}
      throw error;
    }
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = callback();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
function requireString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw createOperationError('INVALID_ARGUMENT', `${field} must be a non-empty string`, { field });
  }
  return value.trim();
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizePositiveInt(value, fallback) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    throw createOperationError('INVALID_ARGUMENT', `Expected a positive number, received ${String(value)}`);
  }
  return Math.floor(num);
}

/**
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function normalizeNowMs(value, fallback = Date.now()) {
  if (value === undefined || value === null) return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw createOperationError('INVALID_ARGUMENT', `Expected a non-negative timestamp, received ${String(value)}`);
  }
  return Math.floor(num);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function serializeJson(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

/**
 * @param {unknown} raw
 * @returns {Record<string, unknown> | null}
 */
function parseJsonObject(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Idempotently create the cross-process lease & RAG index intent tables and indexes.
 * @param {any} db
 */
function ensureCrossProcessLeaseSchema(db) {
  if (!db || typeof db.exec !== 'function') {
    throw createOperationError('INVALID_ARGUMENT', 'A valid SQLite database handle is required');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS cross_process_job_leases (
      lease_key TEXT PRIMARY KEY,
      job_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      released_at INTEGER,
      metadata_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_cross_process_job_leases_expires
      ON cross_process_job_leases (expires_at);

    CREATE INDEX IF NOT EXISTS idx_cross_process_job_leases_owner
      ON cross_process_job_leases (owner_id);

    CREATE TABLE IF NOT EXISTS rag_index_intents (
      intent_id TEXT PRIMARY KEY,
      lease_key TEXT NOT NULL,
      paper_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      fencing_token INTEGER NOT NULL,
      source_revision INTEGER NOT NULL DEFAULT 0,
      primary_attachment_id TEXT,
      index_mode TEXT NOT NULL DEFAULT 'auto',
      dedupe_key TEXT,
      status TEXT NOT NULL,
      error_code TEXT,
      error_message TEXT,
      payload_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_rag_index_intents_status_expires
      ON rag_index_intents (status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_rag_index_intents_paper_status
      ON rag_index_intents (paper_id, status);

    CREATE INDEX IF NOT EXISTS idx_rag_index_intents_lease
      ON rag_index_intents (lease_key, fencing_token);

    CREATE INDEX IF NOT EXISTS idx_rag_index_intents_dedupe
      ON rag_index_intents (dedupe_key);
  `);
}

/**
 * Create a collision-resistant process owner identifier:
 * `${pid}:${crypto.randomUUID()}:${bootMarker}`
 *
 * @param {{ pid?: number; bootMarker?: string }} [options]
 * @returns {string}
 */
function createProcessOwnerId(options = {}) {
  const pid = Number.isInteger(options.pid) && Number(options.pid) > 0
    ? Number(options.pid)
    : process.pid;
  const bootMarker = typeof options.bootMarker === 'string' && options.bootMarker.trim()
    ? options.bootMarker.trim()
    : `boot-${Math.max(0, Math.floor(Date.now() / 1000 - os.uptime()))}`;
  return `${pid}:${crypto.randomUUID()}:${bootMarker}`;
}

/**
 * Acquire a cross-process job lease with a strictly monotonically increasing `fencing_token`.
 *
 * @param {any} db
 * @param {{
 *   leaseKey: string;
 *   jobKind: string;
 *   ownerId: string;
 *   ttlMs?: number;
 *   nowMs?: number;
 *   reentrant?: boolean;
 *   metadata?: Record<string, unknown> | null;
 * }} opts
 */
function acquireJobLease(db, opts) {
  const leaseKey = requireString(opts?.leaseKey, 'leaseKey');
  const jobKind = requireString(opts?.jobKind, 'jobKind');
  const ownerId = requireString(opts?.ownerId, 'ownerId');
  const ttlMs = normalizePositiveInt(opts?.ttlMs, DEFAULT_LEASE_TTL_MS);
  const nowMs = normalizeNowMs(opts?.nowMs);
  const reentrant = opts?.reentrant === true;
  const metadataJson = serializeJson(opts?.metadata);

  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    const existing = db.prepare(`
      SELECT lease_key, job_kind, owner_id, fencing_token, acquired_at, heartbeat_at, expires_at, released_at, metadata_json
      FROM cross_process_job_leases
      WHERE lease_key = ?
    `).get(leaseKey);

    const isActive = Boolean(
      existing &&
      existing.released_at === null &&
      Number(existing.expires_at) > nowMs,
    );

    if (isActive) {
      if (reentrant && existing.owner_id === ownerId) {
        const nextExpiresAt = nowMs + ttlMs;
        db.prepare(`
          UPDATE cross_process_job_leases
          SET heartbeat_at = ?, expires_at = ?, metadata_json = COALESCE(?, metadata_json)
          WHERE lease_key = ? AND owner_id = ? AND fencing_token = ? AND released_at IS NULL
        `).run(nowMs, nextExpiresAt, metadataJson, leaseKey, ownerId, existing.fencing_token);

        return {
          acquired: true,
          reentered: true,
          recoveredExpired: false,
          leaseKey,
          jobKind: existing.job_kind,
          ownerId,
          fencingToken: Number(existing.fencing_token),
          acquiredAt: Number(existing.acquired_at),
          heartbeatAt: nowMs,
          expiresAt: nextExpiresAt,
        };
      }

      return {
        acquired: false,
        reentered: false,
        recoveredExpired: false,
        code: 'LEASE_HELD',
        leaseKey,
        holder: {
          jobKind: existing.job_kind,
          ownerId: existing.owner_id,
          fencingToken: Number(existing.fencing_token),
          acquiredAt: Number(existing.acquired_at),
          heartbeatAt: Number(existing.heartbeat_at),
          expiresAt: Number(existing.expires_at),
        },
      };
    }

    const recoveredExpired = Boolean(
      existing && existing.released_at === null && Number(existing.expires_at) <= nowMs,
    );
    const nextFencingToken = (existing ? Number(existing.fencing_token) : 0) + 1;
    const expiresAt = nowMs + ttlMs;

    db.prepare(`
      INSERT INTO cross_process_job_leases (
        lease_key, job_kind, owner_id, fencing_token,
        acquired_at, heartbeat_at, expires_at, released_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(lease_key) DO UPDATE SET
        job_kind = excluded.job_kind,
        owner_id = excluded.owner_id,
        fencing_token = excluded.fencing_token,
        acquired_at = excluded.acquired_at,
        heartbeat_at = excluded.heartbeat_at,
        expires_at = excluded.expires_at,
        released_at = NULL,
        metadata_json = excluded.metadata_json
    `).run(leaseKey, jobKind, ownerId, nextFencingToken, nowMs, nowMs, expiresAt, metadataJson);

    return {
      acquired: true,
      reentered: false,
      recoveredExpired,
      leaseKey,
      jobKind,
      ownerId,
      fencingToken: nextFencingToken,
      acquiredAt: nowMs,
      heartbeatAt: nowMs,
      expiresAt,
    };
  });
}

/**
 * Renew an active lease owned by `(ownerId, fencingToken)`.
 *
 * @param {any} db
 * @param {{
 *   leaseKey: string;
 *   ownerId: string;
 *   fencingToken: number;
 *   ttlMs?: number;
 *   nowMs?: number;
 *   metadata?: Record<string, unknown> | null;
 * }} opts
 */
function renewJobLease(db, opts) {
  const leaseKey = requireString(opts?.leaseKey, 'leaseKey');
  const ownerId = requireString(opts?.ownerId, 'ownerId');
  const fencingToken = normalizePositiveInt(opts?.fencingToken, 0);
  const ttlMs = normalizePositiveInt(opts?.ttlMs, DEFAULT_LEASE_TTL_MS);
  const nowMs = normalizeNowMs(opts?.nowMs);
  const metadataJson = opts?.metadata !== undefined ? serializeJson(opts.metadata) : undefined;

  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    const existing = db.prepare(`
      SELECT lease_key, job_kind, owner_id, fencing_token, acquired_at, heartbeat_at, expires_at, released_at
      FROM cross_process_job_leases
      WHERE lease_key = ?
    `).get(leaseKey);

    if (!existing) {
      return { renewed: false, code: 'LEASE_NOT_FOUND', leaseKey };
    }
    if (Number(existing.fencing_token) !== fencingToken) {
      return {
        renewed: false,
        code: 'FENCING_TOKEN_STALE',
        leaseKey,
        currentFencingToken: Number(existing.fencing_token),
        currentOwnerId: existing.owner_id,
      };
    }
    if (existing.owner_id !== ownerId) {
      return {
        renewed: false,
        code: 'LEASE_OWNER_MISMATCH',
        leaseKey,
        currentOwnerId: existing.owner_id,
      };
    }
    if (existing.released_at !== null) {
      return { renewed: false, code: 'LEASE_RELEASED', leaseKey };
    }
    if (Number(existing.expires_at) <= nowMs) {
      return {
        renewed: false,
        code: 'LEASE_EXPIRED',
        leaseKey,
        expiresAt: Number(existing.expires_at),
      };
    }

    const nextExpiresAt = nowMs + ttlMs;
    if (metadataJson !== undefined) {
      db.prepare(`
        UPDATE cross_process_job_leases
        SET heartbeat_at = ?, expires_at = ?, metadata_json = ?
        WHERE lease_key = ? AND owner_id = ? AND fencing_token = ? AND released_at IS NULL
      `).run(nowMs, nextExpiresAt, metadataJson, leaseKey, ownerId, fencingToken);
    } else {
      db.prepare(`
        UPDATE cross_process_job_leases
        SET heartbeat_at = ?, expires_at = ?
        WHERE lease_key = ? AND owner_id = ? AND fencing_token = ? AND released_at IS NULL
      `).run(nowMs, nextExpiresAt, leaseKey, ownerId, fencingToken);
    }

    return {
      renewed: true,
      leaseKey,
      jobKind: existing.job_kind,
      ownerId,
      fencingToken,
      heartbeatAt: nowMs,
      expiresAt: nextExpiresAt,
    };
  });
}

/**
 * Release a lease while keeping its row & `fencing_token` intact for monotonicity.
 *
 * @param {any} db
 * @param {{
 *   leaseKey: string;
 *   ownerId: string;
 *   fencingToken: number;
 *   nowMs?: number;
 * }} opts
 */
function releaseJobLease(db, opts) {
  const leaseKey = requireString(opts?.leaseKey, 'leaseKey');
  const ownerId = requireString(opts?.ownerId, 'ownerId');
  const fencingToken = normalizePositiveInt(opts?.fencingToken, 0);
  const nowMs = normalizeNowMs(opts?.nowMs);

  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    const existing = db.prepare(`
      SELECT lease_key, owner_id, fencing_token, expires_at, released_at
      FROM cross_process_job_leases
      WHERE lease_key = ?
    `).get(leaseKey);

    if (!existing) {
      return { released: false, code: 'LEASE_NOT_FOUND', leaseKey };
    }
    if (Number(existing.fencing_token) !== fencingToken) {
      return {
        released: false,
        code: 'FENCING_TOKEN_STALE',
        leaseKey,
        currentFencingToken: Number(existing.fencing_token),
      };
    }
    if (existing.owner_id !== ownerId) {
      return {
        released: false,
        code: 'LEASE_OWNER_MISMATCH',
        leaseKey,
        currentOwnerId: existing.owner_id,
      };
    }
    if (existing.released_at !== null) {
      return {
        released: false,
        code: 'LEASE_ALREADY_RELEASED',
        leaseKey,
        releasedAt: Number(existing.released_at),
      };
    }

    const effectiveExpiresAt = Math.min(Number(existing.expires_at), nowMs);
    db.prepare(`
      UPDATE cross_process_job_leases
      SET released_at = ?, expires_at = ?
      WHERE lease_key = ? AND owner_id = ? AND fencing_token = ? AND released_at IS NULL
    `).run(nowMs, effectiveExpiresAt, leaseKey, ownerId, fencingToken);

    return {
      released: true,
      leaseKey,
      ownerId,
      fencingToken,
      releasedAt: nowMs,
    };
  });
}

/**
 * Verify that `(leaseKey, fencingToken[, ownerId])` is still the active, latest
 * fencing holder. Intended to be invoked inside `rag.sqlite` write transactions
 * (with `library.sqlite` locked first) to reject stale late commits.
 *
 * @param {any} db
 * @param {{
 *   leaseKey: string;
 *   fencingToken: number;
 *   ownerId?: string;
 *   nowMs?: number;
 * }} opts
 */
function assertFencingToken(db, opts) {
  const leaseKey = requireString(opts?.leaseKey, 'leaseKey');
  const expectedToken = normalizePositiveInt(opts?.fencingToken, 0);
  const expectedOwnerId = opts?.ownerId !== undefined ? requireString(opts.ownerId, 'ownerId') : null;
  const nowMs = normalizeNowMs(opts?.nowMs);

  ensureCrossProcessLeaseSchema(db);

  const row = db.prepare(`
    SELECT lease_key, job_kind, owner_id, fencing_token, acquired_at, heartbeat_at, expires_at, released_at
    FROM cross_process_job_leases
    WHERE lease_key = ?
  `).get(leaseKey);

  if (!row) {
    throw createOperationError(
      'LEASE_NOT_FOUND',
      `No active lease found for ${leaseKey}`,
      { leaseKey, expectedFencingToken: expectedToken },
    );
  }

  const currentToken = Number(row.fencing_token);
  if (currentToken !== expectedToken) {
    throw createOperationError(
      'FENCING_TOKEN_STALE',
      `Fencing token mismatch for ${leaseKey} (expected ${expectedToken}, current ${currentToken})`,
      {
        leaseKey,
        expectedFencingToken: expectedToken,
        currentFencingToken: currentToken,
        currentOwnerId: row.owner_id,
      },
    );
  }

  if (expectedOwnerId !== null && row.owner_id !== expectedOwnerId) {
    throw createOperationError(
      'LEASE_OWNER_MISMATCH',
      `Lease ${leaseKey} is owned by ${row.owner_id}, not ${expectedOwnerId}`,
      {
        leaseKey,
        expectedOwnerId,
        currentOwnerId: row.owner_id,
        fencingToken: currentToken,
      },
    );
  }

  if (row.released_at !== null) {
    throw createOperationError(
      'LEASE_RELEASED',
      `Lease ${leaseKey} (token ${expectedToken}) has already been released`,
      { leaseKey, fencingToken: currentToken, releasedAt: Number(row.released_at) },
    );
  }

  if (Number(row.expires_at) <= nowMs) {
    throw createOperationError(
      'LEASE_EXPIRED',
      `Lease ${leaseKey} (token ${expectedToken}) expired at ${row.expires_at}`,
      { leaseKey, fencingToken: currentToken, expiresAt: Number(row.expires_at), nowMs },
    );
  }

  return {
    ok: true,
    leaseKey,
    jobKind: row.job_kind,
    ownerId: row.owner_id,
    fencingToken: currentToken,
    acquiredAt: Number(row.acquired_at),
    heartbeatAt: Number(row.heartbeat_at),
    expiresAt: Number(row.expires_at),
  };
}

/**
 * Map a `rag_index_intents` row to a camelCase DTO.
 * @param {any} row
 */
function mapIntentRow(row) {
  if (!row) return null;
  return {
    intentId: row.intent_id,
    leaseKey: row.lease_key,
    paperId: row.paper_id,
    ownerId: row.owner_id,
    fencingToken: Number(row.fencing_token),
    sourceRevision: Number(row.source_revision),
    primaryAttachmentId: row.primary_attachment_id ?? null,
    indexMode: row.index_mode,
    dedupeKey: row.dedupe_key ?? null,
    status: /** @type {IndexIntentStatus} */ (row.status),
    errorCode: row.error_code ?? null,
    errorMessage: row.error_message ?? null,
    payload: parseJsonObject(row.payload_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: Number(row.expires_at),
    completedAt: row.completed_at !== null && row.completed_at !== undefined ? Number(row.completed_at) : null,
  };
}

/**
 * Create a new RAG index intent in initial `reserved` state.
 *
 * @param {any} db
 * @param {{
 *   intentId?: string;
 *   leaseKey: string;
 *   paperId: string;
 *   ownerId: string;
 *   fencingToken: number;
 *   sourceRevision?: number;
 *   primaryAttachmentId?: string | null;
 *   indexMode?: string;
 *   dedupeKey?: string | null;
 *   ttlMs?: number;
 *   nowMs?: number;
 *   payload?: Record<string, unknown> | null;
 *   verifyLease?: boolean;
 * }} opts
 */
function createIndexIntent(db, opts) {
  const leaseKey = requireString(opts?.leaseKey, 'leaseKey');
  const paperId = requireString(opts?.paperId, 'paperId');
  const ownerId = requireString(opts?.ownerId, 'ownerId');
  const fencingToken = normalizePositiveInt(opts?.fencingToken, 0);
  const intentId = typeof opts?.intentId === 'string' && opts.intentId.trim()
    ? opts.intentId.trim()
    : crypto.randomUUID();
  const sourceRevision = opts?.sourceRevision !== undefined && opts.sourceRevision !== null
    ? Math.max(0, Math.floor(Number(opts.sourceRevision) || 0))
    : 0;
  const primaryAttachmentId = typeof opts?.primaryAttachmentId === 'string' && opts.primaryAttachmentId.trim()
    ? opts.primaryAttachmentId.trim()
    : null;
  const indexMode = typeof opts?.indexMode === 'string' && opts.indexMode.trim()
    ? opts.indexMode.trim()
    : 'auto';
  const dedupeKey = typeof opts?.dedupeKey === 'string' && opts.dedupeKey.trim()
    ? opts.dedupeKey.trim()
    : null;
  const ttlMs = normalizePositiveInt(opts?.ttlMs, DEFAULT_INTENT_TTL_MS);
  const nowMs = normalizeNowMs(opts?.nowMs);
  const expiresAt = nowMs + ttlMs;
  const payloadJson = serializeJson(opts?.payload);
  const verifyLease = opts?.verifyLease !== false;

  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    if (verifyLease) {
      assertFencingToken(db, { leaseKey, ownerId, fencingToken, nowMs });
    }

    const existing = db.prepare('SELECT intent_id FROM rag_index_intents WHERE intent_id = ?').get(intentId);
    if (existing) {
      throw createOperationError(
        'INTENT_ALREADY_EXISTS',
        `Index intent ${intentId} already exists`,
        { intentId },
      );
    }

    db.prepare(`
      INSERT INTO rag_index_intents (
        intent_id, lease_key, paper_id, owner_id, fencing_token,
        source_revision, primary_attachment_id, index_mode, dedupe_key,
        status, error_code, error_message, payload_json,
        created_at, updated_at, expires_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', NULL, NULL, ?, ?, ?, ?, NULL)
    `).run(
      intentId,
      leaseKey,
      paperId,
      ownerId,
      fencingToken,
      sourceRevision,
      primaryAttachmentId,
      indexMode,
      dedupeKey,
      payloadJson,
      nowMs,
      nowMs,
      expiresAt,
    );

    const row = db.prepare('SELECT * FROM rag_index_intents WHERE intent_id = ?').get(intentId);
    return mapIntentRow(row);
  });
}

/**
 * Transition an intent to its next allowed state.
 * Enforces `reserved -> prepared -> rag_committed -> completed` and terminal
 * states `failed | cancelled | expired | needs_attention`, rejecting illegal jumps.
 *
 * @param {any} db
 * @param {{
 *   intentId: string;
 *   nextStatus: IndexIntentStatus;
 *   ownerId?: string;
 *   fencingToken?: number;
 *   nowMs?: number;
 *   ttlMs?: number;
 *   expiresAt?: number;
 *   errorCode?: string | null;
 *   errorMessage?: string | null;
 *   payload?: Record<string, unknown> | null;
 *   verifyLease?: boolean;
 * }} opts
 */
function transitionIndexIntent(db, opts) {
  const intentId = requireString(opts?.intentId, 'intentId');
  const nextStatus = /** @type {IndexIntentStatus} */ (requireString(opts?.nextStatus, 'nextStatus'));
  const nowMs = normalizeNowMs(opts?.nowMs);
  const verifyLease = opts?.verifyLease !== false;

  if (!ALL_INTENT_STATUSES.includes(nextStatus)) {
    throw createOperationError(
      'INVALID_INTENT_STATUS',
      `Unknown intent status: ${nextStatus}`,
      { intentId, nextStatus },
    );
  }

  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    const row = db.prepare('SELECT * FROM rag_index_intents WHERE intent_id = ?').get(intentId);
    if (!row) {
      throw createOperationError(
        'INTENT_NOT_FOUND',
        `Index intent ${intentId} not found`,
        { intentId },
      );
    }

    const currentStatus = /** @type {IndexIntentStatus} */ (row.status);
    const allowedNext = ALLOWED_INTENT_TRANSITIONS[currentStatus] ?? [];
    if (!allowedNext.includes(nextStatus)) {
      throw createOperationError(
        'INVALID_INTENT_TRANSITION',
        `Illegal index intent transition for ${intentId}: ${currentStatus} -> ${nextStatus}`,
        { intentId, fromStatus: currentStatus, toStatus: nextStatus },
      );
    }

    if (opts?.ownerId !== undefined && row.owner_id !== opts.ownerId) {
      throw createOperationError(
        'INTENT_OWNER_MISMATCH',
        `Index intent ${intentId} belongs to ${row.owner_id}, not ${opts.ownerId}`,
        { intentId, expectedOwnerId: opts.ownerId, currentOwnerId: row.owner_id },
      );
    }

    if (opts?.fencingToken !== undefined && Number(row.fencing_token) !== Number(opts.fencingToken)) {
      throw createOperationError(
        'FENCING_TOKEN_STALE',
        `Index intent ${intentId} fencing token mismatch`,
        {
          intentId,
          expectedFencingToken: Number(opts.fencingToken),
          currentFencingToken: Number(row.fencing_token),
        },
      );
    }

    const isForwardProgress =
      nextStatus === 'prepared' ||
      nextStatus === 'rag_committed' ||
      nextStatus === 'completed';

    if (verifyLease && isForwardProgress) {
      assertFencingToken(db, {
        leaseKey: row.lease_key,
        ownerId: row.owner_id,
        fencingToken: Number(row.fencing_token),
        nowMs,
      });
    }

    const isTerminal = TERMINAL_INTENT_STATUSES.includes(nextStatus);
    const completedAt = isTerminal ? nowMs : null;
    const nextExpiresAt = opts?.expiresAt !== undefined
      ? normalizeNowMs(opts.expiresAt)
      : (opts?.ttlMs !== undefined ? nowMs + normalizePositiveInt(opts.ttlMs, DEFAULT_INTENT_TTL_MS) : Number(row.expires_at));
    const nextErrorCode = opts?.errorCode !== undefined
      ? (opts.errorCode ? String(opts.errorCode) : null)
      : row.error_code;
    const nextErrorMessage = opts?.errorMessage !== undefined
      ? (opts.errorMessage ? String(opts.errorMessage) : null)
      : row.error_message;
    const nextPayloadJson = opts?.payload !== undefined
      ? serializeJson(opts.payload)
      : row.payload_json;

    db.prepare(`
      UPDATE rag_index_intents
      SET status = ?,
          error_code = ?,
          error_message = ?,
          payload_json = ?,
          updated_at = ?,
          expires_at = ?,
          completed_at = ?
      WHERE intent_id = ?
    `).run(
      nextStatus,
      nextErrorCode,
      nextErrorMessage,
      nextPayloadJson,
      nowMs,
      nextExpiresAt,
      completedAt,
      intentId,
    );

    const updated = db.prepare('SELECT * FROM rag_index_intents WHERE intent_id = ?').get(intentId);
    return mapIntentRow(updated);
  });
}

/**
 * Idempotently reconcile non-terminal intents whose TTL expired or whose lease
 * was released, expired, or superseded by a newer fencing token.
 *
 * - `reserved` / `prepared` -> `expired` (safe to retry from scratch)
 * - `rag_committed` -> `needs_attention` (RAG write committed before crash; needs sync)
 *
 * @param {any} db
 * @param {number} [nowMs]
 */
function reconcileStaleIntents(db, nowMs = Date.now()) {
  const effectiveNow = normalizeNowMs(nowMs);
  ensureCrossProcessLeaseSchema(db);

  return runImmediateTransaction(db, () => {
    const activeRows = db.prepare(`
      SELECT
        i.*,
        l.owner_id AS lease_owner_id,
        l.fencing_token AS lease_fencing_token,
        l.expires_at AS lease_expires_at,
        l.released_at AS lease_released_at
      FROM rag_index_intents i
      LEFT JOIN cross_process_job_leases l ON l.lease_key = i.lease_key
      WHERE i.status IN ('reserved', 'prepared', 'rag_committed')
    `).all();

    /** @type {Array<{ intentId: string; paperId: string; previousStatus: IndexIntentStatus; nextStatus: IndexIntentStatus; reason: string }>} */
    const reconciledIntents = [];
    let expiredCount = 0;
    let needsAttentionCount = 0;

    const updateStmt = db.prepare(`
      UPDATE rag_index_intents
      SET status = ?,
          error_code = ?,
          error_message = ?,
          updated_at = ?,
          completed_at = ?
      WHERE intent_id = ? AND status IN ('reserved', 'prepared', 'rag_committed')
    `);

    for (const row of activeRows) {
      const intentExpired = Number(row.expires_at) <= effectiveNow;
      const leaseMissing = row.lease_fencing_token === null || row.lease_fencing_token === undefined;
      const leaseReleased = !leaseMissing && row.lease_released_at !== null;
      const leaseExpired = !leaseMissing && Number(row.lease_expires_at) <= effectiveNow;
      const leaseSuperseded = !leaseMissing && (
        Number(row.lease_fencing_token) !== Number(row.fencing_token) ||
        row.lease_owner_id !== row.owner_id
      );

      if (!intentExpired && !leaseMissing && !leaseReleased && !leaseExpired && !leaseSuperseded) {
        continue;
      }

      const reason = leaseSuperseded
        ? 'lease_superseded'
        : (leaseReleased
          ? 'lease_released'
          : (leaseMissing
            ? 'lease_missing'
            : (leaseExpired ? 'lease_expired' : 'intent_ttl_expired')));

      const previousStatus = /** @type {IndexIntentStatus} */ (row.status);
      /** @type {IndexIntentStatus} */
      const nextStatus = previousStatus === 'rag_committed' ? 'needs_attention' : 'expired';
      const errorCode = nextStatus === 'needs_attention'
        ? 'INTENT_STALE_AFTER_RAG_COMMIT'
        : 'INTENT_STALE_EXPIRED';
      const errorMessage = `Reconciled stale intent (${previousStatus} -> ${nextStatus}, reason: ${reason})`;

      updateStmt.run(
        nextStatus,
        errorCode,
        errorMessage,
        effectiveNow,
        effectiveNow,
        row.intent_id,
      );

      if (nextStatus === 'needs_attention') {
        needsAttentionCount += 1;
      } else {
        expiredCount += 1;
      }

      reconciledIntents.push({
        intentId: row.intent_id,
        paperId: row.paper_id,
        previousStatus,
        nextStatus,
        reason,
      });
    }

    return {
      reconciledAt: effectiveNow,
      totalReconciled: reconciledIntents.length,
      expiredCount,
      needsAttentionCount,
      reconciledIntents,
    };
  });
}

module.exports = {
  ACTIVE_INTENT_STATUSES,
  ALLOWED_INTENT_TRANSITIONS,
  ALL_INTENT_STATUSES,
  DEFAULT_INTENT_TTL_MS,
  DEFAULT_LEASE_TTL_MS,
  TERMINAL_INTENT_STATUSES,
  acquireJobLease,
  assertFencingToken,
  createIndexIntent,
  createProcessOwnerId,
  ensureCrossProcessLeaseSchema,
  reconcileStaleIntents,
  releaseJobLease,
  renewJobLease,
  transitionIndexIntent,
};
