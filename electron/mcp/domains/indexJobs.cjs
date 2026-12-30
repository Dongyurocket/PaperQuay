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
const { sanitizeErrorForExternal } = require('../../shared/mcpSecretGuard.cjs');
const { boundedInt, cleanString } = require('./shared.cjs');

const MAX_RETAINED_JOBS = 100;
const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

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
 * Tool 1 (RO): `get_index_job_status`
 * Query status & per-paper progress of an async background job (by `jobId`) or list recent jobs.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getIndexJobStatus(service, options = {}) {
  const manager = getJobManagerForService(service);
  const jobId = cleanString(options?.jobId);
  if (jobId) {
    const job = manager.getJob(jobId);
    if (!job) {
      throw createOperationError('JOB_NOT_FOUND', `Background job not found: ${jobId}`, { jobId });
    }
    return job;
  }
  return manager.listJobs({
    kind: cleanString(options?.kind) || undefined,
    phase: cleanString(options?.phase) || undefined,
    limit: options?.limit,
  });
}

/**
 * Tool 2 (W · Class A): `cancel_index_job`
 * Abort an active background job cleanly via `AbortController`, settling in-flight
 * short transactions and preserving completed per-paper results.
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
  return getJobManagerForService(service).cancelJob(jobId);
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
    operationId: 'jobs.get_status',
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
    operationId: 'jobs.cancel',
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
  DEFAULT_DRAIN_TIMEOUT_MS,
  GET_INDEX_JOB_STATUS_SCHEMA,
  INDEX_JOBS_OPERATION_DEFINITIONS,
  INDEX_JOBS_TOOL_DEFINITIONS,
  cancelIndexJob,
  createJobManager,
  drainBackgroundWork,
  getActiveJobCount,
  getIndexJobStatus,
  getJobManagerForService,
  isBackupRestorePending,
  startAsyncJob,
  waitForIndexJob,
};
