'use strict';

/**
 * In-process asynchronous background job manager + 2 MCP/CLI tools:
 * - `get_index_job_status` (RO)
 * - `cancel_index_job` (W · Class A)
 *
 * Guarantees:
 * - Per-paper mutual exclusion across active background jobs in the same process
 *   (complementing cross-process SQLite leases).
 * - Immediate cancellation via `AbortController` so in-flight HTTP requests abort
 *   cleanly and terminal counts conserve `total === succeeded + skipped + failed + cancelled`.
 * - Per-paper pre-flight re-check of `BACKUP_RESTORE_PENDING` before every item.
 * - Graceful shutdown `drainBackgroundWork` aborts active jobs and waits up to
 *   `timeoutMs` (default 5000ms) so finished per-paper results & leases settle cleanly.
 * - Every externalized error passes through `sanitizeErrorForExternal`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, defineOperation } = require('../../core/operationCatalog.cjs');
const { sanitizeErrorForExternal, stripSensitiveMineruFields } = require('../../shared/mcpSecretGuard.cjs');
const { isWithinRoot, safeRealpathSync } = require('../../shared/pathUtils.cjs');
const { openSqliteWithTimeout, withTransaction } = require('../../backend/nodeSqlite.cjs');
const { boundedInt, cleanString } = require('./shared.cjs');

const MAX_RETAINED_JOBS = 100;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
const CLI_JOBS_DB_FILENAME = 'paperquay-jobs.sqlite';
const CLI_ASYNC_JOB_HEARTBEAT_STALE_MS = 30_000;
const DEFAULT_CANCEL_GRACE_MS = 3_000;
const DEFAULT_CANCEL_POLL_MS = 150;
const ACTIVE_JOB_PHASES = new Set(['queued', 'running', 'cancelling']);
const TERMINAL_JOB_PHASES = new Set(['completed', 'cancelled', 'failed']);

const ALLOW_WHILE_APP_RUNNING_SCHEMA = {
  type: 'boolean',
  description:
    'Allow a checked parallel write while the PaperQuay desktop app is running (default false). Optional when autonomous parallel write mode is enabled.',
  default: false,
};

/** @typedef {'queued' | 'running' | 'cancelling' | 'completed' | 'cancelled' | 'failed'} JobPhase */
/** @typedef {'succeeded' | 'skipped' | 'failed' | 'cancelled'} PerPaperStatus */

/**
 * Check whether a desktop backup restore is pending for `dataDir`.
 * Matches `PaperQuayKnowledgeService.prototype.assertWritable`.
 *
 * @param {string | null | undefined} dataDir
 * @returns {boolean}
 */
function isBackupRestorePending(dataDir) {
  const cleaned = cleanString(dataDir);
  if (!cleaned) return false;
  try {
    const pendingPath = path.join(path.dirname(cleaned), 'PaperQuay-restore', 'pending.json');
    return fs.existsSync(pendingPath);
  } catch {
    return false;
  }
}

/**
 * Create a self-contained background job manager.
 */
function createJobManager() {
  /** @type {Map<string, Record<string, any>>} */
  const jobs = new Map();
  /** @type {Map<string, string>} */
  const activePaperLocks = new Map();

  function pruneOldJobs() {
    if (jobs.size <= MAX_RETAINED_JOBS) return;
    for (const [jobId, record] of jobs.entries()) {
      if (jobs.size <= MAX_RETAINED_JOBS) break;
      if (record.phase === 'completed' || record.phase === 'cancelled' || record.phase === 'failed') {
        jobs.delete(jobId);
      }
    }
  }

  /**
   * Build a clean immutable-style JSON snapshot of a job record.
   * @param {Record<string, any>} record
   * @param {{ includePerPaperResults?: boolean }} [opts]
   */
  function snapshotJob(record, { includePerPaperResults = true } = {}) {
    return {
      jobId: record.jobId,
      kind: record.kind,
      phase: record.phase,
      status: record.phase,
      total: record.total,
      queued: record.queued,
      running: record.running,
      succeeded: record.succeeded,
      skipped: record.skipped,
      failed: record.failed,
      cancelled: record.cancelled,
      startedAt: record.startedAt,
      updatedAt: record.updatedAt,
      finishedAt: record.finishedAt,
      ...(record.errorCode ? { errorCode: record.errorCode } : {}),
      ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
      ...(record.warning ? { warning: record.warning } : {}),
      ...(record.metadata && Object.keys(record.metadata).length > 0 ? { metadata: { ...record.metadata } } : {}),
      ...(includePerPaperResults ? { perPaperResults: record.perPaperResults.map((/** @type {any} */ r) => ({ ...r })) } : {}),
    };
  }

  /**
   * Start an asynchronous per-paper background job.
   *
   * @param {{
   *   kind: string;
   *   dataDir?: string;
   *   items: Array<Record<string, any>>;
   *   runItem: (item: Record<string, any>, ctx: {
   *     signal: AbortSignal;
   *     jobId: string;
   *     index: number;
   *     total: number;
   *   }) => Promise<Record<string, any>>;
   *   signal?: AbortSignal;
   *   metadata?: Record<string, any>;
   *   warning?: string | null;
   *   onComplete?: (snapshot: Record<string, any>) => void;
   * }} spec
   */
  function startJob(spec) {
    const kind = cleanString(spec?.kind) || 'background-job';
    const items = Array.isArray(spec?.items) ? spec.items : [];
    const runItem = spec?.runItem;
    if (typeof runItem !== 'function') {
      throw createOperationError('INVALID_ARGUMENT', 'startAsyncJob requires a runItem function');
    }

    const jobId = `job_${kind.replace(/[^a-z0-9]+/gi, '_')}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const controller = new AbortController();
    const outerSignal = spec?.signal;
    const onOuterAbort = () => {
      if (!controller.signal.aborted) {
        controller.abort(outerSignal?.reason || createOperationError('CANCELLED', `Job ${jobId} aborted`));
      }
    };
    if (outerSignal) {
      if (outerSignal.aborted) {
        onOuterAbort();
      } else {
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      }
    }

    const nowMs = Date.now();
    /** @type {Record<string, any>} */
    const record = {
      jobId,
      kind,
      phase: /** @type {JobPhase} */ (items.length === 0 ? 'completed' : 'queued'),
      total: items.length,
      queued: items.length,
      running: 0,
      succeeded: 0,
      skipped: 0,
      failed: 0,
      cancelled: 0,
      perPaperResults: /** @type {Array<Record<string, any>>} */ ([]),
      startedAt: nowMs,
      updatedAt: nowMs,
      finishedAt: items.length === 0 ? nowMs : null,
      errorCode: null,
      errorMessage: null,
      warning: spec?.warning || null,
      metadata: spec?.metadata && typeof spec.metadata === 'object' ? { ...spec.metadata } : {},
      controller,
      cancelRequested: false,
      donePromise: Promise.resolve(),
    };

    jobs.set(jobId, record);
    pruneOldJobs();

    if (items.length === 0) {
      if (outerSignal) {
        outerSignal.removeEventListener('abort', onOuterAbort);
      }
      try {
        spec?.onComplete?.(snapshotJob(record));
      } catch {}
      return {
        ...snapshotJob(record, { includePerPaperResults: false }),
        done: record.donePromise,
      };
    }

    const run = async () => {
      record.phase = record.cancelRequested || controller.signal.aborted ? 'cancelling' : 'running';
      record.updatedAt = Date.now();

      /** @type {string | null} */
      let stopBatchCode = null;
      /** @type {string | null} */
      let stopBatchMessage = null;

      try {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i] && typeof items[i] === 'object' ? items[i] : { paperId: String(items[i] ?? '') };
          const paperId = canonicalPaperId(item.paperId || item.documentKey || '') || cleanString(item.paperId || item.documentKey) || `item-${i}`;

          if (stopBatchCode) {
            record.queued = Math.max(0, record.queued - 1);
            record.cancelled += 1;
            record.perPaperResults.push({
              paperId,
              status: 'cancelled',
              errorCode: stopBatchCode,
              errorMessage: stopBatchMessage || stopBatchCode,
            });
            record.updatedAt = Date.now();
            continue;
          }

          // Re-check BACKUP_RESTORE_PENDING before every single paper item.
          if (isBackupRestorePending(spec?.dataDir)) {
            stopBatchCode = 'BACKUP_RESTORE_PENDING';
            stopBatchMessage = 'PaperQuay backup restore is pending; background job stopped before starting remaining papers.';
            record.errorCode = stopBatchCode;
            record.errorMessage = stopBatchMessage;
            record.queued = Math.max(0, record.queued - 1);
            record.cancelled += 1;
            record.perPaperResults.push({
              paperId,
              status: 'cancelled',
              errorCode: stopBatchCode,
              errorMessage: stopBatchMessage,
            });
            record.updatedAt = Date.now();
            continue;
          }

          if (controller.signal.aborted || record.cancelRequested) {
            record.queued = Math.max(0, record.queued - 1);
            record.cancelled += 1;
            record.perPaperResults.push({
              paperId,
              status: 'cancelled',
              reason: 'CANCELLED',
            });
            record.updatedAt = Date.now();
            continue;
          }

          // In-process per-paper mutual exclusion across concurrent jobs.
          const existingLockJobId = activePaperLocks.get(paperId);
          if (existingLockJobId && existingLockJobId !== jobId) {
            record.queued = Math.max(0, record.queued - 1);
            record.skipped += 1;
            record.perPaperResults.push({
              paperId,
              status: 'skipped',
              reason: 'PAPER_JOB_ACTIVE',
              errorCode: 'PAPER_JOB_ACTIVE',
              errorMessage: `Paper ${paperId} is already being processed by active job ${existingLockJobId}.`,
              activeJobId: existingLockJobId,
            });
            record.updatedAt = Date.now();
            continue;
          }

          activePaperLocks.set(paperId, jobId);
          record.queued = Math.max(0, record.queued - 1);
          record.running += 1;
          record.updatedAt = Date.now();

          try {
            const outcome = await runItem(
              { ...item, paperId },
              {
                signal: controller.signal,
                jobId,
                index: i,
                total: items.length,
              },
            );

            const normalizedStatus = normalizePerPaperStatus(outcome?.status, controller.signal.aborted);
            /** @type {Record<string, any>} */
            const cleanedOutcome = {
              paperId,
              ...(outcome && typeof outcome === 'object' ? outcome : {}),
              status: normalizedStatus,
            };
            delete cleanedOutcome.stopBatch;
            delete cleanedOutcome.stopReason;
            delete cleanedOutcome.stopMessage;

            if (normalizedStatus === 'succeeded') record.succeeded += 1;
            else if (normalizedStatus === 'skipped') record.skipped += 1;
            else if (normalizedStatus === 'cancelled') record.cancelled += 1;
            else record.failed += 1;

            record.perPaperResults.push(cleanedOutcome);

            if (outcome?.stopBatch === true) {
              stopBatchCode = cleanString(outcome.stopReason) || cleanString(outcome.errorCode) || 'BATCH_STOPPED';
              stopBatchMessage = cleanString(outcome.stopMessage) || cleanString(outcome.errorMessage) || stopBatchCode;
              record.errorCode = stopBatchCode;
              record.errorMessage = stopBatchMessage;
            }
          } catch (error) {
            const aborted = controller.signal.aborted || isAbortLikeError(error);
            const sanitized = sanitizeErrorForExternal(error);
            if (aborted) {
              record.cancelled += 1;
              record.perPaperResults.push({
                paperId,
                status: 'cancelled',
                reason: 'CANCELLED',
                errorCode: sanitized.code === 'INTERNAL_ERROR' ? 'CANCELLED' : sanitized.code,
                errorMessage: sanitized.message,
              });
            } else {
              record.failed += 1;
              record.perPaperResults.push({
                paperId,
                status: 'failed',
                errorCode: sanitized.code,
                errorMessage: sanitized.message,
              });
              if (sanitized.code === 'BACKUP_RESTORE_PENDING') {
                stopBatchCode = sanitized.code;
                stopBatchMessage = sanitized.message;
                record.errorCode = sanitized.code;
                record.errorMessage = sanitized.message;
              }
            }
          } finally {
            record.running = Math.max(0, record.running - 1);
            if (activePaperLocks.get(paperId) === jobId) {
              activePaperLocks.delete(paperId);
            }
            record.updatedAt = Date.now();
          }
        }
      } finally {
        if (outerSignal) {
          outerSignal.removeEventListener('abort', onOuterAbort);
        }
        record.finishedAt = Date.now();
        record.updatedAt = record.finishedAt;
        if (record.errorCode === 'BACKUP_RESTORE_PENDING' || record.cancelRequested || controller.signal.aborted) {
          record.phase = 'cancelled';
        } else if (record.failed > 0 && record.succeeded === 0 && record.skipped === 0 && record.cancelled === 0) {
          record.phase = 'failed';
        } else {
          record.phase = 'completed';
        }
        try {
          spec?.onComplete?.(snapshotJob(record));
        } catch {}
      }
    };

    // Launch asynchronously on next microtask so caller receives jobId immediately.
    record.donePromise = Promise.resolve().then(run).catch(() => {});

    return {
      ...snapshotJob(record, { includePerPaperResults: false }),
      done: record.donePromise,
    };
  }

  /**
   * @param {string} jobId
   */
  function getJob(jobId) {
    const record = jobs.get(cleanString(jobId));
    return record ? snapshotJob(record) : null;
  }

  /**
   * @param {{ kind?: string; phase?: string; limit?: number }} [opts]
   */
  function listJobs(opts = {}) {
    const kindFilter = cleanString(opts.kind);
    const phaseFilter = cleanString(opts.phase);
    const limit = boundedInt(opts.limit, 20, 1, 100);

    const all = [...jobs.values()]
      .filter((record) => {
        if (kindFilter && record.kind !== kindFilter) return false;
        if (phaseFilter && record.phase !== phaseFilter) return false;
        return true;
      })
      .sort((a, b) => b.startedAt - a.startedAt);

    return {
      total: all.length,
      activeCount: all.filter((r) => r.phase === 'queued' || r.phase === 'running' || r.phase === 'cancelling').length,
      jobs: all.slice(0, limit).map((record) => snapshotJob(record, { includePerPaperResults: false })),
    };
  }

  /**
   * Request cancellation of an active background job.
   * @param {string} jobId
   */
  function cancelJob(jobId) {
    const id = cleanString(jobId);
    if (!id) {
      throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
    }
    const record = jobs.get(id);
    if (!record) {
      throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${id}`, { jobId: id });
    }

    const alreadyTerminal =
      record.phase === 'completed' || record.phase === 'cancelled' || record.phase === 'failed';
    if (alreadyTerminal) {
      return {
        ok: true,
        cancelled: false,
        alreadyTerminal: true,
        job: snapshotJob(record),
      };
    }

    record.cancelRequested = true;
    record.phase = 'cancelling';
    record.updatedAt = Date.now();
    if (!record.controller.signal.aborted) {
      record.controller.abort(createOperationError('CANCELLED', `Background job ${id} was cancelled`));
    }

    return {
      ok: true,
      cancelled: true,
      alreadyTerminal: false,
      job: snapshotJob(record),
    };
  }

  /**
   * Abort all active jobs and wait up to `timeoutMs` for them to finish cleanly.
   * @param {{ timeoutMs?: number }} [opts]
   */
  async function drain({ timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS } = {}) {
    const active = [...jobs.values()].filter(
      (record) => record.phase === 'queued' || record.phase === 'running' || record.phase === 'cancelling',
    );
    if (active.length === 0) {
      return { drained: true, timedOut: false, abortedCount: 0, remaining: 0 };
    }

    for (const record of active) {
      record.cancelRequested = true;
      if (record.phase === 'queued' || record.phase === 'running') {
        record.phase = 'cancelling';
        record.updatedAt = Date.now();
      }
      if (!record.controller.signal.aborted) {
        record.controller.abort(
          createOperationError('CANCELLED', `Background job ${record.jobId} aborted during shutdown`),
        );
      }
    }

    const waitAll = Promise.allSettled(active.map((record) => record.donePromise));
    const safeTimeout = Math.max(0, Math.floor(Number(timeoutMs) || 0));
    let timedOut = false;

    if (safeTimeout > 0) {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      timedOut = await Promise.race([
        waitAll.then(() => false),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(true), safeTimeout);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    } else {
      await waitAll;
    }

    const remaining = [...jobs.values()].filter(
      (record) => record.phase === 'queued' || record.phase === 'running' || record.phase === 'cancelling',
    ).length;

    return {
      drained: !timedOut && remaining === 0,
      timedOut,
      abortedCount: active.length,
      remaining,
    };
  }

  function activeCount() {
    let count = 0;
    for (const record of jobs.values()) {
      if (record.phase === 'queued' || record.phase === 'running' || record.phase === 'cancelling') {
        count += 1;
      }
    }
    return count;
  }

  /** @param {string} jobId */
  function waitForJob(jobId) {
    const record = jobs.get(cleanString(jobId));
    return record ? record.donePromise : Promise.resolve();
  }

  return {
    activeCount,
    cancelJob,
    drain,
    getJob,
    listJobs,
    startJob,
    waitForJob,
  };
}

/**
 * @param {unknown} rawStatus
 * @param {boolean} aborted
 * @returns {PerPaperStatus}
 */
function normalizePerPaperStatus(rawStatus, aborted) {
  const s = cleanString(rawStatus).toLowerCase();
  if (s === 'succeeded' || s === 'indexed' || s === 'parsed' || s === 'ready' || s === 'ok') {
    return 'succeeded';
  }
  if (s === 'skipped' || s === 'already-indexed' || s === 'already-parsed') {
    return 'skipped';
  }
  if (s === 'cancelled' || s === 'canceled' || s === 'paused' || s === 'aborted') {
    return 'cancelled';
  }
  if (s === 'failed' || s === 'error') {
    return 'failed';
  }
  return aborted ? 'cancelled' : 'succeeded';
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isAbortLikeError(error) {
  if (!error || typeof error !== 'object') return false;
  const err = /** @type {Record<string, any>} */ (error);
  const code = cleanString(err.code).toUpperCase();
  return err.name === 'AbortError'
    || code === 'ABORTED'
    || code === 'ABORT_ERR'
    || code === 'CANCELLED'
    || code === 'CANCELED'
    || code === 'MINERU_PARSE_CANCELLED'
    || code === 'EMBEDDING_CANCELLED'
    || code === 'OVERVIEW_PAUSED';
}

/** @type {WeakMap<object, ReturnType<typeof createJobManager>>} */
const serviceManagers = new WeakMap();
/** @type {Set<ReturnType<typeof createJobManager>>} */
const activeManagers = new Set();

/**
 * Resolve the job manager scoped to a service instance (with prototype chain awareness
 * so `Object.create(service)` runtime wrappers share the parent service's job registry!).
 *
 * @param {any} service
 * @returns {ReturnType<typeof createJobManager>}
 */
function getJobManagerForService(service) {
  if (service && typeof service === 'object') {
    let cursor = service;
    while (cursor && cursor !== Object.prototype) {
      const existing = serviceManagers.get(cursor);
      if (existing) return existing;
      const proto = Object.getPrototypeOf(cursor);
      if (!proto || proto === Object.prototype || proto.constructor?.name === 'PaperQuayKnowledgeService') {
        break;
      }
      cursor = proto;
    }
    const target = cursor || service;
    const manager = createJobManager();
    serviceManagers.set(target, manager);
    activeManagers.add(manager);
    return manager;
  }

  // Fallback anonymous manager when no service object is supplied.
  if (!defaultFallbackManager) {
    defaultFallbackManager = createJobManager();
    activeManagers.add(defaultFallbackManager);
  }
  return defaultFallbackManager;
}

/** @type {ReturnType<typeof createJobManager> | null} */
let defaultFallbackManager = null;

/**
 * Start an asynchronous job bound to `service`.
 *
 * @param {any} service
 * @param {{
 *   kind: string;
 *   items: Array<Record<string, any>>;
 *   runItem: (item: Record<string, any>, ctx: {
 *     signal: AbortSignal;
 *     jobId: string;
 *     index: number;
 *     total: number;
 *   }) => Promise<Record<string, any>>;
 *   signal?: AbortSignal;
 *   metadata?: Record<string, any>;
 *   warning?: string | null;
 *   onComplete?: (snapshot: Record<string, any>) => void;
 * }} spec
 */
function startAsyncJob(service, spec) {
  const manager = getJobManagerForService(service);
  return manager.startJob({
    ...spec,
    dataDir: service?.appPaths?.dataDir || '',
  });
}

/**
 * Wait for a specific background job to settle (useful in tests and internal coordination).
 * @param {any} service
 * @param {string} jobId
 */
function waitForIndexJob(service, jobId) {
  return getJobManagerForService(service).waitForJob(jobId);
}

/**
 * Return active background job count for `service`.
 * @param {any} service
 * @returns {number}
 */
function getActiveJobCount(service) {
  return getJobManagerForService(service).activeCount();
}

/**
 * Resolve the persistent SQLite job store path `<dataDir>/paperquay-jobs.sqlite`.
 * @param {string | null | undefined} dataDir
 * @returns {string}
 */
function resolveCliJobsDbPath(dataDir) {
  const cleaned = cleanString(dataDir);
  if (!cleaned) return '';
  return path.join(path.resolve(cleaned), CLI_JOBS_DB_FILENAME);
}

/**
 * Resolve the managed JSONL log path `<dataDir>/logs/cli-jobs/<jobId>.jsonl`.
 * Rejects path traversal or invalid job IDs.
 *
 * @param {string | null | undefined} dataDir
 * @param {string} jobId
 * @returns {string}
 */
function resolveCliJobLogPath(dataDir, jobId) {
  const cleanedDir = cleanString(dataDir);
  const cleanedId = cleanString(jobId);
  if (!cleanedDir) {
    throw createOperationError('INVALID_ARGUMENT', 'dataDir is required');
  }
  if (!cleanedId || !/^[a-zA-Z0-9._-]+$/.test(cleanedId) || cleanedId.includes('..')) {
    throw createOperationError('INVALID_ARGUMENT', `Invalid jobId: ${String(jobId ?? '')}`, { jobId: cleanedId });
  }
  const logsRoot = path.join(path.resolve(cleanedDir), 'logs', 'cli-jobs');
  const resolved = path.join(logsRoot, `${cleanedId}.jsonl`);
  if (!isWithinRoot(resolved, logsRoot)) {
    throw createOperationError('INVALID_ARGUMENT', `Job log path escapes logs directory for ${cleanedId}`, { jobId: cleanedId });
  }
  return resolved;
}

/**
 * Check whether an OS process ID is currently alive via `process.kill(pid, 0)`.
 * Treats `EPERM` (exists but owned by another user/elevation) as alive.
 *
 * @param {unknown} pid
 * @returns {boolean}
 */
function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isSafeInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error)?.code === 'EPERM';
  }
}

/**
 * Idempotently ensure the persistent `cli_async_jobs` SQLite table exists.
 * @param {any} db
 */
function ensureCliAsyncJobsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cli_async_jobs (
      job_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      pid INTEGER,
      status TEXT NOT NULL,
      phase TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      heartbeat_at INTEGER,
      finished_at INTEGER,
      total INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      failed INTEGER NOT NULL DEFAULT 0,
      cancelled INTEGER NOT NULL DEFAULT 0,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      log_path TEXT,
      args_json TEXT,
      metadata_json TEXT,
      result_json TEXT,
      error_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_cli_async_jobs_updated_at
      ON cli_async_jobs (updated_at DESC);

    CREATE INDEX IF NOT EXISTS idx_cli_async_jobs_phase
      ON cli_async_jobs (phase);
  `);
}

/**
 * Open `<dataDir>/paperquay-jobs.sqlite` safely.
 * In `readonly` mode, returns `null` when the file does not yet exist without creating it.
 * Caller MUST always `.close()` the returned DB in a `finally` block.
 *
 * @param {string | null | undefined} dataDir
 * @param {{ readonly?: boolean }} [options]
 * @returns {any | null}
 */
function openCliJobsDb(dataDir, { readonly = false } = {}) {
  const dbPath = resolveCliJobsDbPath(dataDir);
  if (!dbPath) return null;
  if (readonly) {
    if (!fs.existsSync(dbPath)) return null;
    return openSqliteWithTimeout(dbPath, { readOnly: true });
  }
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = openSqliteWithTimeout(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    ensureCliAsyncJobsSchema(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {}
    throw error;
  }
}

/**
 * Safely parse a JSON text column.
 * @param {unknown} raw
 * @returns {any}
 */
function parseJsonColumn(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Sanitize and serialize an arbitrary value for storage in SQLite.
 * @param {unknown} value
 * @returns {string | null}
 */
function serializeSanitizedJson(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(stripSensitiveMineruFields(value));
}

/**
 * Map a raw SQLite `cli_async_jobs` row into a normalized snapshot with optional
 * PID liveness (`process.kill(pid, 0)`) and heartbeat staleness (>30s) detection.
 *
 * @param {Record<string, any> | null | undefined} row
 * @param {{
 *   checkLiveness?: boolean;
 *   nowMs?: number;
 *   staleMs?: number;
 *   includeArgs?: boolean;
 * }} [options]
 * @returns {Record<string, any> | null}
 */
function mapCliAsyncJobRow(row, options = {}) {
  if (!row || typeof row !== 'object') return null;

  const checkLiveness = options.checkLiveness !== false;
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
  const staleMs = Number.isFinite(Number(options.staleMs)) && Number(options.staleMs) > 0
    ? Number(options.staleMs)
    : CLI_ASYNC_JOB_HEARTBEAT_STALE_MS;

  const pid = Number.isSafeInteger(Number(row.pid)) && Number(row.pid) > 0 ? Number(row.pid) : null;
  const rawPhase = cleanString(row.phase) || cleanString(row.status) || 'queued';
  const createdAt = Number(row.created_at) || 0;
  const updatedAt = Number(row.updated_at) || createdAt;
  const heartbeatAt = row.heartbeat_at !== null && row.heartbeat_at !== undefined
    ? Number(row.heartbeat_at)
    : null;
  const finishedAt = row.finished_at !== null && row.finished_at !== undefined
    ? Number(row.finished_at)
    : null;

  const total = Math.max(0, Math.floor(Number(row.total) || 0));
  const completed = Math.max(0, Math.floor(Number(row.completed) || 0));
  const succeeded = Math.max(0, Math.floor(Number(row.succeeded) || 0));
  const skipped = Math.max(0, Math.floor(Number(row.skipped) || 0));
  const failed = Math.max(0, Math.floor(Number(row.failed) || 0));
  const cancelled = Math.max(0, Math.floor(Number(row.cancelled) || 0));
  const cancelRequested = Number(row.cancel_requested) === 1;

  const metadata = parseJsonColumn(row.metadata_json);
  const result = parseJsonColumn(row.result_json);
  const parsedError = parseJsonColumn(row.error_json);

  let effectivePhase = rawPhase;
  let effectiveStatus = cleanString(row.status) || rawPhase;
  let orphaned = false;
  let heartbeatStale = false;
  /** @type {boolean | null} */
  let pidAlive = pid !== null ? isPidAlive(pid) : null;
  let errorCode = cleanString(parsedError?.code) || null;
  let errorMessage = cleanString(parsedError?.message) || null;

  if (checkLiveness && ACTIVE_JOB_PHASES.has(rawPhase)) {
    if (pid !== null && pidAlive === false) {
      orphaned = true;
      effectivePhase = 'failed';
      effectiveStatus = 'orphaned';
      errorCode = errorCode || 'JOB_ORPHANED';
      errorMessage = errorMessage
        || `Background worker process (PID ${pid}) is no longer running. Retry the command to resume or rerun.`;
    } else if (rawPhase === 'running' || rawPhase === 'cancelling') {
      const lastPulse = heartbeatAt && heartbeatAt > 0 ? heartbeatAt : updatedAt;
      if (lastPulse > 0 && nowMs - lastPulse > staleMs) {
        orphaned = true;
        heartbeatStale = true;
        effectivePhase = 'failed';
        effectiveStatus = 'orphaned';
        errorCode = errorCode || 'JOB_HEARTBEAT_STALE';
        errorMessage = errorMessage
          || `Background worker heartbeat is stale (> ${Math.round(staleMs / 1000)}s without updates). Retry the command to resume or rerun.`;
      }
    } else if (rawPhase === 'queued') {
      const lastPulse = Math.max(createdAt, updatedAt, heartbeatAt || 0);
      if (lastPulse > 0 && nowMs - lastPulse > staleMs) {
        orphaned = true;
        heartbeatStale = true;
        effectivePhase = 'failed';
        effectiveStatus = 'orphaned';
        errorCode = errorCode || 'JOB_START_TIMEOUT';
        errorMessage = errorMessage
          || `Queued background worker did not start within ${Math.round(staleMs / 1000)}s. Retry the command to rerun.`;
      }
    }
  }

  const isRunning = effectivePhase === 'running' || effectivePhase === 'cancelling';
  const runningCount = isRunning ? (total > completed ? 1 : 0) : 0;
  const queuedCount = effectivePhase === 'queued'
    ? total
    : (isRunning ? Math.max(0, total - completed - runningCount) : 0);

  /** @type {Record<string, any>} */
  const snapshot = {
    jobId: String(row.job_id),
    kind: String(row.kind),
    operationId: String(row.operation_id),
    pid,
    pidAlive,
    persisted: true,
    phase: effectivePhase,
    status: effectiveStatus,
    total,
    completed,
    queued: queuedCount,
    running: runningCount,
    succeeded,
    skipped,
    failed,
    cancelled,
    cancelRequested,
    createdAt,
    startedAt: createdAt,
    updatedAt,
    heartbeatAt,
    finishedAt,
    logPath: cleanString(row.log_path) || null,
    ...(orphaned ? { orphaned: true } : {}),
    ...(heartbeatStale ? { heartbeatStale: true } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(parsedError ? { error: parsedError } : {}),
    ...(result !== null ? { result } : {}),
    ...(metadata && typeof metadata === 'object' && Object.keys(metadata).length > 0 ? { metadata } : {}),
  };

  if (options.includeArgs) {
    snapshot.args = parseJsonColumn(row.args_json) || {};
  }

  return snapshot;
}

/**
 * Upsert a persistent CLI async job row into `<dataDir>/paperquay-jobs.sqlite`.
 * Strictly uses `INSERT ... ON CONFLICT (job_id) DO UPDATE` (NEVER `INSERT OR REPLACE` per ADR-0001).
 *
 * @param {string} dataDir
 * @param {{
 *   jobId: string;
 *   kind: string;
 *   operationId: string;
 *   pid?: number | null;
 *   status?: string;
 *   phase?: string;
 *   createdAt?: number;
 *   updatedAt?: number;
 *   heartbeatAt?: number | null;
 *   finishedAt?: number | null;
 *   total?: number;
 *   completed?: number;
 *   succeeded?: number;
 *   skipped?: number;
 *   failed?: number;
 *   cancelled?: number;
 *   cancelRequested?: boolean;
 *   logPath?: string | null;
 *   args?: Record<string, any> | null;
 *   metadata?: Record<string, any> | null;
 *   result?: Record<string, any> | null;
 *   error?: Record<string, any> | null;
 * }} record
 */
function upsertCliAsyncJob(dataDir, record) {
  const jobId = cleanString(record?.jobId);
  if (!jobId) {
    throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
  }
  const kind = cleanString(record?.kind) || 'cli-async-job';
  const operationId = cleanString(record?.operationId) || kind;
  const phase = cleanString(record?.phase) || cleanString(record?.status) || 'queued';
  const status = cleanString(record?.status) || phase;
  const nowMs = Date.now();
  const createdAt = Number.isFinite(Number(record?.createdAt)) ? Number(record.createdAt) : nowMs;
  const updatedAt = Number.isFinite(Number(record?.updatedAt)) ? Number(record.updatedAt) : nowMs;
  const heartbeatAt = record?.heartbeatAt !== undefined && record?.heartbeatAt !== null
    ? Number(record.heartbeatAt)
    : null;
  const finishedAt = record?.finishedAt !== undefined && record?.finishedAt !== null
    ? Number(record.finishedAt)
    : null;
  const pid = Number.isSafeInteger(Number(record?.pid)) && Number(record?.pid) > 0
    ? Number(record.pid)
    : null;
  const total = Math.max(0, Math.floor(Number(record?.total) || 0));
  const completed = Math.max(0, Math.floor(Number(record?.completed) || 0));
  const succeeded = Math.max(0, Math.floor(Number(record?.succeeded) || 0));
  const skipped = Math.max(0, Math.floor(Number(record?.skipped) || 0));
  const failed = Math.max(0, Math.floor(Number(record?.failed) || 0));
  const cancelled = Math.max(0, Math.floor(Number(record?.cancelled) || 0));
  const cancelRequested = record?.cancelRequested === true ? 1 : 0;
  const logPath = cleanString(record?.logPath) || null;
  const argsJson = serializeSanitizedJson(record?.args);
  const metadataJson = serializeSanitizedJson(record?.metadata);
  const resultJson = serializeSanitizedJson(record?.result);
  const errorJson = record?.error ? JSON.stringify(sanitizeErrorForExternal(record.error)) : null;

  const db = openCliJobsDb(dataDir, { readonly: false });
  if (!db) {
    throw createOperationError('INVALID_ARGUMENT', 'dataDir is required for persistent CLI async jobs');
  }
  try {
    const row = withTransaction(db, () => {
      db.prepare(`
        INSERT INTO cli_async_jobs (
          job_id, kind, operation_id, pid, status, phase,
          created_at, updated_at, heartbeat_at, finished_at,
          total, completed, succeeded, skipped, failed, cancelled,
          cancel_requested, log_path, args_json, metadata_json, result_json, error_json
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
        ON CONFLICT(job_id) DO UPDATE SET
          kind = excluded.kind,
          operation_id = excluded.operation_id,
          pid = COALESCE(excluded.pid, cli_async_jobs.pid),
          status = excluded.status,
          phase = excluded.phase,
          updated_at = excluded.updated_at,
          heartbeat_at = COALESCE(excluded.heartbeat_at, cli_async_jobs.heartbeat_at),
          finished_at = COALESCE(excluded.finished_at, cli_async_jobs.finished_at),
          total = excluded.total,
          completed = excluded.completed,
          succeeded = excluded.succeeded,
          skipped = excluded.skipped,
          failed = excluded.failed,
          cancelled = excluded.cancelled,
          cancel_requested = MAX(cli_async_jobs.cancel_requested, excluded.cancel_requested),
          log_path = COALESCE(excluded.log_path, cli_async_jobs.log_path),
          args_json = COALESCE(excluded.args_json, cli_async_jobs.args_json),
          metadata_json = COALESCE(excluded.metadata_json, cli_async_jobs.metadata_json),
          result_json = COALESCE(excluded.result_json, cli_async_jobs.result_json),
          error_json = COALESCE(excluded.error_json, cli_async_jobs.error_json)
      `).run(
        jobId, kind, operationId, pid, status, phase,
        createdAt, updatedAt, heartbeatAt, finishedAt,
        total, completed, succeeded, skipped, failed, cancelled,
        cancelRequested, logPath, argsJson, metadataJson, resultJson, errorJson,
      );
      return db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(jobId);
    });
    return mapCliAsyncJobRow(row, { checkLiveness: false });
  } finally {
    db.close();
  }
}

/**
 * Partially update an existing persistent CLI async job row in `<dataDir>/paperquay-jobs.sqlite`.
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @param {Record<string, any>} patch
 */
function updateCliAsyncJob(dataDir, jobId, patch = {}) {
  const id = cleanString(jobId);
  if (!id) {
    throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
  }
  const db = openCliJobsDb(dataDir, { readonly: false });
  if (!db) return null;
  try {
    const row = withTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(id);
      if (!existing) return null;

      /** @type {string[]} */
      const sets = [];
      /** @type {any[]} */
      const params = [];

      /** @param {string} col @param {any} val */
      const pushSet = (col, val) => {
        sets.push(`${col} = ?`);
        params.push(val);
      };

      if (patch.pid !== undefined) {
        const num = Number(patch.pid);
        pushSet('pid', Number.isSafeInteger(num) && num > 0 ? num : null);
      }
      if (patch.phase !== undefined) pushSet('phase', cleanString(patch.phase) || existing.phase);
      if (patch.status !== undefined) pushSet('status', cleanString(patch.status) || existing.status);
      pushSet('updated_at', Number.isFinite(Number(patch.updatedAt)) ? Number(patch.updatedAt) : Date.now());
      if (patch.heartbeatAt !== undefined) {
        pushSet('heartbeat_at', patch.heartbeatAt === null ? null : Number(patch.heartbeatAt));
      }
      if (patch.finishedAt !== undefined) {
        pushSet('finished_at', patch.finishedAt === null ? null : Number(patch.finishedAt));
      }
      for (const [prop, col] of [
        ['total', 'total'],
        ['completed', 'completed'],
        ['succeeded', 'succeeded'],
        ['skipped', 'skipped'],
        ['failed', 'failed'],
        ['cancelled', 'cancelled'],
      ]) {
        if (patch[prop] !== undefined) {
          pushSet(col, Math.max(0, Math.floor(Number(patch[prop]) || 0)));
        }
      }
      if (patch.cancelRequested !== undefined) {
        pushSet('cancel_requested', patch.cancelRequested ? 1 : 0);
      }
      if (patch.logPath !== undefined) {
        pushSet('log_path', cleanString(patch.logPath) || null);
      }
      if (patch.metadata !== undefined) {
        pushSet('metadata_json', serializeSanitizedJson(patch.metadata));
      }
      if (patch.result !== undefined) {
        pushSet('result_json', serializeSanitizedJson(patch.result));
      }
      if (patch.error !== undefined) {
        pushSet('error_json', patch.error ? JSON.stringify(sanitizeErrorForExternal(patch.error)) : null);
      }

      params.push(id);
      db.prepare(`UPDATE cli_async_jobs SET ${sets.join(', ')} WHERE job_id = ?`).run(...params);
      return db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(id);
    });
    return mapCliAsyncJobRow(row, { checkLiveness: false });
  } finally {
    db.close();
  }
}

/**
 * Update heartbeat timestamp (and optionally PID) for a running CLI async worker.
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @param {{ pid?: number; nowMs?: number }} [options]
 * @returns {boolean}
 */
function touchCliAsyncJobHeartbeat(dataDir, jobId, options = {}) {
  const id = cleanString(jobId);
  if (!id) return false;
  const db = openCliJobsDb(dataDir, { readonly: false });
  if (!db) return false;
  try {
    const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now();
    const pid = Number.isSafeInteger(Number(options.pid)) && Number(options.pid) > 0
      ? Number(options.pid)
      : null;
    const res = withTransaction(db, () => {
      if (pid !== null) {
        return db.prepare(`
          UPDATE cli_async_jobs
          SET heartbeat_at = ?, updated_at = ?, pid = COALESCE(pid, ?)
          WHERE job_id = ?
        `).run(nowMs, nowMs, pid, id);
      }
      return db.prepare(`
        UPDATE cli_async_jobs
        SET heartbeat_at = ?, updated_at = ?
        WHERE job_id = ?
      `).run(nowMs, nowMs, id);
    });
    return Number(res?.changes) > 0;
  } finally {
    db.close();
  }
}

/**
 * Check whether `cancel_requested = 1` has been persisted for `jobId` (read-only).
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @returns {boolean}
 */
function isCliAsyncJobCancelRequested(dataDir, jobId) {
  const id = cleanString(jobId);
  if (!id) return false;
  const db = openCliJobsDb(dataDir, { readonly: true });
  if (!db) return false;
  try {
    const row = db.prepare('SELECT cancel_requested FROM cli_async_jobs WHERE job_id = ?').get(id);
    return Boolean(row && Number(row.cancel_requested) === 1);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/**
 * Read a single persistent CLI async job from `<dataDir>/paperquay-jobs.sqlite` (strictly read-only).
 *
 * @param {string | null | undefined} dataDir
 * @param {string} jobId
 * @param {{ checkLiveness?: boolean; nowMs?: number; staleMs?: number; includeArgs?: boolean }} [options]
 * @returns {Record<string, any> | null}
 */
function getCliAsyncJob(dataDir, jobId, options = {}) {
  const id = cleanString(jobId);
  if (!id) return null;
  const db = openCliJobsDb(dataDir, { readonly: true });
  if (!db) return null;
  try {
    const row = db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(id);
    return mapCliAsyncJobRow(row, options);
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/**
 * List persistent CLI async jobs from `<dataDir>/paperquay-jobs.sqlite` (strictly read-only).
 *
 * @param {string | null | undefined} dataDir
 * @param {{
 *   kind?: string;
 *   phase?: string;
 *   limit?: number;
 *   checkLiveness?: boolean;
 *   nowMs?: number;
 *   staleMs?: number;
 * }} [options]
 * @returns {Array<Record<string, any>>}
 */
function listCliAsyncJobs(dataDir, options = {}) {
  const db = openCliJobsDb(dataDir, { readonly: true });
  if (!db) return [];
  try {
    const kindFilter = cleanString(options.kind);
    const phaseFilter = cleanString(options.phase);
    const limit = boundedInt(options.limit, 20, 1, 100);

    const rows = db.prepare(`
      SELECT * FROM cli_async_jobs
      ORDER BY created_at DESC, updated_at DESC
      LIMIT 200
    `).all();

    /** @type {Array<Record<string, any>>} */
    const mapped = [];
    for (const row of rows) {
      const item = mapCliAsyncJobRow(row, {
        checkLiveness: options.checkLiveness,
        nowMs: options.nowMs,
        staleMs: options.staleMs,
      });
      if (!item) continue;
      if (kindFilter && item.kind !== kindFilter) continue;
      if (phaseFilter && item.phase !== phaseFilter) continue;
      mapped.push(item);
      if (mapped.length >= limit) break;
    }
    return mapped;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

/**
 * Atomically request cancellation of a persisted CLI async job in SQLite.
 * If the recorded worker PID is already dead, transitions the job directly to `cancelled`.
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @returns {{
 *   ok: true;
 *   cancelled: boolean;
 *   alreadyTerminal: boolean;
 *   persisted: true;
 *   job: Record<string, any>;
 * } | null}
 */
function cancelCliAsyncJob(dataDir, jobId) {
  const id = cleanString(jobId);
  if (!id) {
    throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
  }
  const dbPath = resolveCliJobsDbPath(dataDir);
  if (!dbPath || !fs.existsSync(dbPath)) return null;

  const db = openCliJobsDb(dataDir, { readonly: false });
  if (!db) return null;
  try {
    const outcome = withTransaction(db, () => {
      const existing = db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(id);
      if (!existing) return null;

      const currentPhase = cleanString(existing.phase) || 'queued';
      if (TERMINAL_JOB_PHASES.has(currentPhase)) {
        return {
          cancelled: false,
          alreadyTerminal: true,
          row: existing,
        };
      }

      const nowMs = Date.now();
      const pid = Number.isSafeInteger(Number(existing.pid)) && Number(existing.pid) > 0
        ? Number(existing.pid)
        : null;
      const alive = pid !== null && isPidAlive(pid);
      const nextPhase = alive ? 'cancelling' : 'cancelled';
      const finishedAt = alive ? existing.finished_at : nowMs;

      db.prepare(`
        UPDATE cli_async_jobs
        SET cancel_requested = 1,
            phase = ?,
            status = ?,
            updated_at = ?,
            finished_at = COALESCE(finished_at, ?)
        WHERE job_id = ?
      `).run(nextPhase, nextPhase, nowMs, finishedAt, id);

      const updated = db.prepare('SELECT * FROM cli_async_jobs WHERE job_id = ?').get(id);
      return {
        cancelled: true,
        alreadyTerminal: false,
        row: updated,
      };
    });

    if (!outcome) return null;
    const job = mapCliAsyncJobRow(outcome.row, { checkLiveness: !outcome.alreadyTerminal });
    return {
      ok: true,
      cancelled: outcome.cancelled,
      alreadyTerminal: outcome.alreadyTerminal,
      persisted: true,
      job: /** @type {Record<string, any>} */ (job),
    };
  } finally {
    db.close();
  }
}

/**
 * Request cancellation of a persisted CLI async job, wait up to `graceMs` (default 3000ms)
 * for the detached worker to stop cleanly after seeing `cancel_requested = 1`, and send
 * a gentle `SIGTERM` only if the worker PID is still alive after the grace window.
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @param {{ graceMs?: number; pollIntervalMs?: number }} [options]
 */
async function cancelCliAsyncJobWithGrace(dataDir, jobId, options = {}) {
  const result = cancelCliAsyncJob(dataDir, jobId);
  if (!result) {
    throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${cleanString(jobId)}`, {
      jobId: cleanString(jobId),
    });
  }
  if (!result.cancelled) {
    return result;
  }

  const pid = Number(result.job?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || !isPidAlive(pid)) {
    return result;
  }

  const graceMs = Number.isFinite(Number(options.graceMs)) && Number(options.graceMs) >= 0
    ? Math.floor(Number(options.graceMs))
    : DEFAULT_CANCEL_GRACE_MS;
  const pollIntervalMs = Number.isFinite(Number(options.pollIntervalMs)) && Number(options.pollIntervalMs) > 0
    ? Math.floor(Number(options.pollIntervalMs))
    : DEFAULT_CANCEL_POLL_MS;

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
      timer.unref?.();
    });
    const latest = getCliAsyncJob(dataDir, jobId, { checkLiveness: true });
    if (!latest || TERMINAL_JOB_PHASES.has(latest.phase) || !isPidAlive(pid)) {
      return {
        ...result,
        signalSent: false,
        job: latest || result.job,
      };
    }
  }

  let signalSent = false;
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
      signalSent = true;
    } catch {}
  }

  const finalJob = getCliAsyncJob(dataDir, jobId, { checkLiveness: true }) || result.job;
  return {
    ...result,
    signalSent,
    job: finalJob,
  };
}

/**
 * Read the sanitized JSONL progress log tail for a CLI async job (`pq job logs <jobId> [--tail 50]`).
 * Strictly read-only and verifies log path containment within `<dataDir>/logs/cli-jobs/`.
 *
 * @param {string} dataDir
 * @param {string} jobId
 * @param {{ tail?: number }} [options]
 */
function readCliAsyncJobLogs(dataDir, jobId, options = {}) {
  const id = cleanString(jobId);
  if (!id) {
    throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
  }
  const cleanedDataDir = cleanString(dataDir);
  if (!cleanedDataDir) {
    throw createOperationError('INVALID_ARGUMENT', 'dataDir is required');
  }

  const tail = boundedInt(options?.tail, 50, 1, 1000);
  const logsRoot = path.join(path.resolve(cleanedDataDir), 'logs', 'cli-jobs');
  const defaultLogPath = resolveCliJobLogPath(cleanedDataDir, id);

  const job = getCliAsyncJob(cleanedDataDir, id, { checkLiveness: false });
  let targetLogPath = defaultLogPath;
  if (job?.logPath && path.isAbsolute(job.logPath) && isWithinRoot(path.resolve(job.logPath), logsRoot)) {
    targetLogPath = path.resolve(job.logPath);
  }

  const logExists = fs.existsSync(targetLogPath);
  if (!job && !logExists) {
    throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${id}`, { jobId: id });
  }

  if (!logExists) {
    return {
      jobId: id,
      logPath: targetLogPath,
      exists: false,
      totalLines: 0,
      returnedLines: 0,
      truncated: false,
      tail,
      entries: [],
      lines: [],
    };
  }

  const lstat = fs.lstatSync(targetLogPath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw createOperationError('UNSAFE_PATH', 'Job log file must be a regular non-symlink file.', { jobId: id });
  }
  const realLogsRoot = fs.existsSync(logsRoot) ? safeRealpathSync(logsRoot) : logsRoot;
  const realLogPath = safeRealpathSync(targetLogPath);
  if (!isWithinRoot(realLogPath, realLogsRoot)) {
    throw createOperationError('UNSAFE_PATH', 'Resolved job log file escapes managed logs directory.', { jobId: id });
  }

  const rawText = fs.readFileSync(realLogPath, 'utf8');
  const allLines = rawText.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const sliced = allLines.slice(-tail);
  /** @type {Array<Record<string, any>>} */
  const entries = [];
  /** @type {string[]} */
  const sanitizedLines = [];

  for (const line of sliced) {
    try {
      const parsed = stripSensitiveMineruFields(JSON.parse(line));
      entries.push(parsed && typeof parsed === 'object' ? parsed : { value: parsed });
      sanitizedLines.push(JSON.stringify(parsed));
    } catch {
      const cleanedLine = /** @type {string} */ (stripSensitiveMineruFields(line));
      entries.push({ raw: cleanedLine });
      sanitizedLines.push(cleanedLine);
    }
  }

  return {
    jobId: id,
    logPath: targetLogPath,
    exists: true,
    totalLines: allLines.length,
    returnedLines: entries.length,
    truncated: allLines.length > entries.length,
    tail,
    entries,
    lines: sanitizedLines,
  };
}

/**
 * Tool 1 (RO): `get_index_job_status`
 * Query status & per-paper progress of an async background job (by `jobId`) or list recent jobs.
 * Merges in-process jobs with persistent cross-process SQLite CLI async jobs.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getIndexJobStatus(service, options = {}) {
  const manager = getJobManagerForService(service);
  const dataDir = cleanString(service?.appPaths?.dataDir);
  const jobId = cleanString(options?.jobId);
  if (jobId) {
    const inMemory = manager.getJob(jobId);
    if (inMemory) {
      return inMemory;
    }
    if (dataDir) {
      const persisted = getCliAsyncJob(dataDir, jobId, { checkLiveness: true });
      if (persisted) {
        return persisted;
      }
    }
    throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${jobId}`, { jobId });
  }

  const kind = cleanString(options?.kind) || undefined;
  const phase = cleanString(options?.phase) || undefined;
  const limit = boundedInt(options?.limit, 20, 1, 100);

  const memList = manager.listJobs({ kind, phase, limit: 100 });
  const sqlList = dataDir
    ? listCliAsyncJobs(dataDir, { kind, phase, limit: 100, checkLiveness: true })
    : [];

  if (sqlList.length === 0) {
    return {
      total: memList.total,
      activeCount: memList.activeCount,
      jobs: memList.jobs.slice(0, limit),
    };
  }

  /** @type {Map<string, Record<string, any>>} */
  const mergedById = new Map();
  for (const job of sqlList) {
    mergedById.set(job.jobId, job);
  }
  for (const job of memList.jobs) {
    mergedById.set(job.jobId, job);
  }

  const merged = [...mergedById.values()].sort((a, b) => (Number(b.startedAt) || 0) - (Number(a.startedAt) || 0));
  const activeCount = merged.filter((r) => ACTIVE_JOB_PHASES.has(r.phase)).length;

  return {
    total: merged.length,
    activeCount,
    jobs: merged.slice(0, limit),
  };
}

/**
 * Tool 2 (W · Class A): `cancel_index_job`
 * Abort an active background job cleanly via `AbortController` (in-process) or via
 * SQLite `cancel_requested = 1` (cross-process detached CLI worker), preserving
 * completed per-paper results and releasing cross-process leases.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function cancelIndexJob(service, options = {}) {
  if (!service?.writeGuard && typeof service?.assertWritable === 'function') {
    service.assertWritable(options.allowWhileAppRunning === true, { writeClass: 'A' });
  }
  const jobId = cleanString(options?.jobId);
  if (!jobId) {
    throw createOperationError('INVALID_ARGUMENT', 'jobId is required');
  }
  const manager = getJobManagerForService(service);
  if (manager.getJob(jobId)) {
    return manager.cancelJob(jobId);
  }
  const dataDir = cleanString(service?.appPaths?.dataDir);
  if (dataDir) {
    const persistedResult = cancelCliAsyncJob(dataDir, jobId);
    if (persistedResult) {
      return persistedResult;
    }
  }
  throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${jobId}`, { jobId });
}

/**
 * Gracefully abort & drain background jobs for `service` (or all managers when `service` is omitted)
 * within `timeoutMs` (default 5000ms).
 *
 * @param {any} [service]
 * @param {{ timeoutMs?: number }} [options]
 */
async function drainBackgroundWork(service, options = {}) {
  const timeoutMs = Number.isFinite(Number(options?.timeoutMs))
    ? Math.max(0, Math.floor(Number(options.timeoutMs)))
    : DEFAULT_DRAIN_TIMEOUT_MS;

  if (service && typeof service === 'object') {
    return getJobManagerForService(service).drain({ timeoutMs });
  }

  const managers = [...activeManagers];
  if (managers.length === 0) {
    return { drained: true, timedOut: false, abortedCount: 0, remaining: 0 };
  }
  const results = await Promise.all(managers.map((mgr) => mgr.drain({ timeoutMs })));
  return {
    drained: results.every((r) => r.drained),
    timedOut: results.some((r) => r.timedOut),
    abortedCount: results.reduce((sum, r) => sum + r.abortedCount, 0),
    remaining: results.reduce((sum, r) => sum + r.remaining, 0),
  };
}

const GET_INDEX_JOB_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    jobId: {
      type: 'string',
      description: 'Specific background job ID returned by an async tool call. Omit to list recent jobs.',
    },
    kind: {
      type: 'string',
      description: 'Optional job kind filter when listing jobs (e.g. rag-index, mineru-parse, overview-generate).',
    },
    phase: {
      type: 'string',
      enum: ['queued', 'running', 'cancelling', 'completed', 'cancelled', 'failed'],
      description: 'Optional job phase filter when listing jobs.',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 20,
      description: 'Maximum recent jobs to list when jobId is omitted (1-100, default 20).',
    },
  },
};

const CANCEL_INDEX_JOB_SCHEMA = {
  type: 'object',
  required: ['jobId'],
  properties: {
    jobId: {
      type: 'string',
      description: 'Background job ID to cancel.',
    },
    allowWhileAppRunning: ALLOW_WHILE_APP_RUNNING_SCHEMA,
  },
};

const INDEX_JOBS_OPERATION_DEFINITIONS = Object.freeze([
  defineOperation({
    operationId: 'job.status',
    domain: 'indexJobs',
    readOnly: true,
    writeClass: 'read',
    inputSchema: GET_INDEX_JOB_STATUS_SCHEMA,
    mcpMeta: {
      name: 'get_index_job_status',
      description:
        'Inspect real-time progress and per-paper results (total/queued/running/succeeded/skipped/failed/cancelled, perPaperResults[]) of an asynchronous background indexing, MinerU parse, or overview generation job, or list recent jobs.',
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['job', 'status'],
      summary: 'Inspect background job status and per-paper progress',
      supportsJsonl: false,
    },
    handler: (ctx, input) => getIndexJobStatus(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
  defineOperation({
    operationId: 'job.cancel',
    domain: 'indexJobs',
    readOnly: false,
    writeClass: 'A',
    inputSchema: CANCEL_INDEX_JOB_SCHEMA,
    mcpMeta: {
      name: 'cancel_index_job',
      description:
        'Cancel an active asynchronous background job via AbortController, immediately aborting in-flight HTTP requests, preserving completed per-paper results, and releasing cross-process leases.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      profiles: ['full', 'core'],
    },
    cliMeta: {
      path: ['job', 'cancel'],
      summary: 'Cancel an active background job cleanly',
      supportsJsonl: false,
    },
    handler: (ctx, input) => cancelIndexJob(ctx.service, /** @type {Record<string, any>} */ (input || {})),
  }),
]);

const INDEX_JOBS_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'get_index_job_status',
    domain: 'indexJobs',
    method: 'getIndexJobStatus',
    writeClass: 'read',
    annotations: INDEX_JOBS_OPERATION_DEFINITIONS[0].mcpMeta.annotations,
    description: INDEX_JOBS_OPERATION_DEFINITIONS[0].mcpMeta.description,
    inputSchema: GET_INDEX_JOB_STATUS_SCHEMA,
  },
  {
    name: 'cancel_index_job',
    domain: 'indexJobs',
    method: 'cancelIndexJob',
    writeClass: 'A',
    conditional: true,
    annotations: INDEX_JOBS_OPERATION_DEFINITIONS[1].mcpMeta.annotations,
    description: INDEX_JOBS_OPERATION_DEFINITIONS[1].mcpMeta.description,
    inputSchema: CANCEL_INDEX_JOB_SCHEMA,
  },
]);

module.exports = {
  CANCEL_INDEX_JOB_SCHEMA,
  CLI_ASYNC_JOB_HEARTBEAT_STALE_MS,
  CLI_JOBS_DB_FILENAME,
  DEFAULT_DRAIN_TIMEOUT_MS,
  GET_INDEX_JOB_STATUS_SCHEMA,
  INDEX_JOBS_OPERATION_DEFINITIONS,
  INDEX_JOBS_TOOL_DEFINITIONS,
  cancelCliAsyncJob,
  cancelCliAsyncJobWithGrace,
  cancelIndexJob,
  createJobManager,
  drainBackgroundWork,
  ensureCliAsyncJobsSchema,
  getActiveJobCount,
  getCliAsyncJob,
  getIndexJobStatus,
  getJobManagerForService,
  isBackupRestorePending,
  isCliAsyncJobCancelRequested,
  isPidAlive,
  listCliAsyncJobs,
  readCliAsyncJobLogs,
  resolveCliJobLogPath,
  resolveCliJobsDbPath,
  startAsyncJob,
  touchCliAsyncJobHeartbeat,
  updateCliAsyncJob,
  upsertCliAsyncJob,
  waitForIndexJob,
};
