'use strict';

/**
 * Detached CLI Asynchronous Job Spawner & Background Worker (D-CLI-1).
 *
 * Architecture:
 * 1. `spawnDetachedCliAsyncJob(options)` creates a persistent `queued` row in
 *    `<dataDir>/paperquay-jobs.sqlite` (via `UPSERT`, never `INSERT OR REPLACE`),
 *    initializes `<dataDir>/logs/cli-jobs/<jobId>.jsonl`, spawns a detached child
 *    process (`detached: true, stdio: 'ignore', windowsHide: true`) running
 *    `[entryPath, '__internal-job-worker', '--job-id', jobId, '--data-dir', dataDir]`,
 *    calls `child.unref()`, and returns `{ async: true, jobId, pid, phase: 'queued', logPath }`
 *    so the parent CLI process can exit without aborting the background job.
 * 2. `runDetachedCliAsyncWorker(options)` loads the persisted job record, writes
 *    its live PID, heartbeats every 5s, polls `cancel_requested` every 500ms to
 *    abort its `AbortController`, streams sanitized JSONL progress lines to `logPath`,
 *    updates live counts and terminal `result_json` / `error_json`, and cleanly
 *    closes all SQLite handles on exit.
 *
 * Security & privacy invariants:
 * - Zero plaintext secrets in SQLite args/metadata/results/errors or JSONL logs
 *   (all serialized data passes through `stripSensitiveMineruFields` / `sanitizeErrorForExternal`).
 * - Lazy-requires `knowledgeMcpService.cjs` and `buildUnifiedCatalog.cjs` inside
 *   the worker execution path only (static literal specifiers for esbuild).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {
  CLI_EXIT_CODES,
  createOperationError,
  resolveCliExitCode,
} = require('../core/operationCatalog.cjs');
const {
  sanitizeErrorForExternal,
  stripSensitiveMineruFields,
} = require('../shared/mcpSecretGuard.cjs');
const {
  getCliAsyncJob,
  isCliAsyncJobCancelRequested,
  resolveCliJobLogPath,
  touchCliAsyncJobHeartbeat,
  updateCliAsyncJob,
  upsertCliAsyncJob,
} = require('../mcp/domains/indexJobs.cjs');

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_CANCEL_POLL_INTERVAL_MS = 500;

/** @type {Readonly<Record<string, string>>} */
const OPERATION_KIND_MAP = Object.freeze({
  'rag.index_papers': 'rag-index',
  'mineru.parse': 'mineru-parse',
  'overview.generate': 'overview-generate',
});

const DETACHED_ASYNC_OPERATION_IDS = Object.freeze(Object.keys(OPERATION_KIND_MAP));

const FORBIDDEN_PERSISTED_ARG_KEYS = new Set([
  'password',
  'backuppassword',
  'apikey',
  'api_key',
  'apitoken',
  'api_token',
  'apitokens',
  'api_tokens',
  'token',
  'tokens',
  'usedtoken',
  'used_token',
  'authorization',
  'secrets',
  'secretsencrypted',
  'headers',
]);

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Check whether an operation ID supports detached CLI `--async` execution.
 * @param {unknown} operationId
 * @returns {boolean}
 */
function isDetachedAsyncOperation(operationId) {
  const id = cleanString(operationId);
  return Object.prototype.hasOwnProperty.call(OPERATION_KIND_MAP, id);
}

/**
 * Map an `operationId` to a canonical job `kind` string.
 * @param {string} operationId
 * @param {string} [explicitKind]
 * @returns {string}
 */
function resolveAsyncJobKind(operationId, explicitKind) {
  const explicit = cleanString(explicitKind);
  if (explicit) return explicit;
  const id = cleanString(operationId);
  if (OPERATION_KIND_MAP[id]) return OPERATION_KIND_MAP[id];
  return id.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'cli-async-job';
}

/**
 * Build a safe, sanitized input copy for persistence in `cli_async_jobs.args_json`.
 * Strips `async` (worker runs synchronously inside its own detached process) and
 * removes any secret-like fields.
 *
 * @param {Record<string, any> | null | undefined} rawArgs
 * @returns {Record<string, any>}
 */
function sanitizePersistedJobArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {};
  }
  /** @type {Record<string, any>} */
  const filtered = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (key === 'async' || key === 'allowWhileAppRunning') continue;
    if (FORBIDDEN_PERSISTED_ARG_KEYS.has(key.toLowerCase())) continue;
    filtered[key] = value;
  }
  return /** @type {Record<string, any>} */ (stripSensitiveMineruFields(filtered));
}

/**
 * Append a single sanitized JSONL event line to `logPath`.
 * Never throws (log I/O failures must not abort or corrupt background work).
 *
 * @param {string} logPath
 * @param {string} type
 * @param {Record<string, unknown>} payload
 */
function appendSanitizedJobLog(logPath, type, payload) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const entry = {
      type,
      timestamp: new Date().toISOString(),
      payload: stripSensitiveMineruFields(payload && typeof payload === 'object' ? payload : { value: payload }),
    };
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // Best-effort diagnostic log; never fail job execution.
  }
}

/**
 * Parse internal worker CLI arguments:
 * `['__internal-job-worker', '--job-id', '<id>', '--data-dir', '<dir>']`
 *
 * @param {readonly string[]} argv
 * @returns {{ jobId: string; dataDir: string }}
 */
function parseInternalWorkerArgs(argv) {
  const tokens = Array.isArray(argv) ? argv.map((t) => String(t)) : [];
  let jobId = '';
  let dataDir = '';

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '__internal-job-worker') continue;
    if (token === '--job-id' && i + 1 < tokens.length) {
      jobId = tokens[i + 1];
      i += 1;
    } else if (token.startsWith('--job-id=')) {
      jobId = token.slice('--job-id='.length);
    } else if (token === '--data-dir' && i + 1 < tokens.length) {
      dataDir = tokens[i + 1];
      i += 1;
    } else if (token.startsWith('--data-dir=')) {
      dataDir = token.slice('--data-dir='.length);
    }
  }

  return {
    jobId: cleanString(jobId),
    dataDir: cleanString(dataDir),
  };
}

/**
 * Resolve default CLI entry script path for spawning detached workers.
 * @param {string | undefined} explicitEntryPath
 * @returns {string}
 */
function resolveWorkerEntryPath(explicitEntryPath) {
  const explicit = cleanString(explicitEntryPath);
  if (explicit) return path.resolve(explicit);
  const argv1 = cleanString(process.argv[1]);
  if (argv1 && fs.existsSync(argv1)) {
    return path.resolve(argv1);
  }
  return path.resolve(__dirname, '../../bin/paperquay-cli.cjs');
}

/**
 * Spawn a detached CLI background worker process for a long-running operation
 * (`rag.index_papers`, `mineru.parse`, `overview.generate`).
 *
 * Persists the initial `queued` record into `<dataDir>/paperquay-jobs.sqlite`,
 * initializes `<dataDir>/logs/cli-jobs/<jobId>.jsonl`, spawns a detached child
 * process with `detached: true, stdio: 'ignore', windowsHide: true`, calls
 * `child.unref()`, and returns immediately so the parent CLI can exit cleanly.
 *
 * @param {{
 *   dataDir: string;
 *   operationId: string;
 *   kind?: string;
 *   args?: Record<string, any>;
 *   allowParallel?: boolean;
 *   metadata?: Record<string, any>;
 *   entryPath?: string;
 *   execPath?: string;
 *   env?: NodeJS.ProcessEnv;
 *   spawnImpl?: typeof spawn;
 * }} options
 * @returns {{
 *   async: true;
 *   jobId: string;
 *   kind: string;
 *   operationId: string;
 *   pid: number | null;
 *   phase: 'queued';
 *   status: 'queued';
 *   logPath: string;
 *   createdAt: number;
 * }}
 */
function spawnDetachedCliAsyncJob(options) {
  const dataDir = cleanString(options?.dataDir);
  if (!dataDir) {
    throw createOperationError('INVALID_ARGUMENT', 'dataDir is required to spawn a detached CLI async job');
  }
  const operationId = cleanString(options?.operationId);
  if (!operationId) {
    throw createOperationError('INVALID_ARGUMENT', 'operationId is required to spawn a detached CLI async job');
  }

  const resolvedDataDir = path.resolve(dataDir);
  const kind = resolveAsyncJobKind(operationId, options?.kind);
  const safeKindSlug = kind.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') || 'job';
  const jobId = `job_${safeKindSlug}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const logPath = resolveCliJobLogPath(resolvedDataDir, jobId);
  const createdAt = Date.now();
  const sanitizedArgs = sanitizePersistedJobArgs(options?.args);
  const sanitizedMetadata = {
    ...(options?.metadata && typeof options.metadata === 'object'
      ? /** @type {Record<string, any>} */ (stripSensitiveMineruFields(options.metadata))
      : {}),
    allowParallel: options?.allowParallel === true,
  };

  // Persist initial queued row before spawning the child so the worker always finds its job.
  upsertCliAsyncJob(resolvedDataDir, {
    jobId,
    kind,
    operationId,
    pid: null,
    status: 'queued',
    phase: 'queued',
    createdAt,
    updatedAt: createdAt,
    heartbeatAt: null,
    finishedAt: null,
    total: 0,
    completed: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    cancelled: 0,
    cancelRequested: false,
    logPath,
    args: sanitizedArgs,
    metadata: sanitizedMetadata,
  });

  const entryPath = resolveWorkerEntryPath(options?.entryPath);
  const execPath = cleanString(options?.execPath) || process.execPath;
  const spawnFn = typeof options?.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const childArgs = [entryPath, '__internal-job-worker', '--job-id', jobId, '--data-dir', resolvedDataDir];

  /** @type {NodeJS.ProcessEnv} */
  const childEnv = {
    ...process.env,
    ...(options?.env || {}),
  };
  if (process.versions && process.versions.electron) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  let child;
  try {
    child = spawnFn(execPath, childArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv,
    });
  } catch (error) {
    const sanitizedErr = sanitizeErrorForExternal(error);
    updateCliAsyncJob(resolvedDataDir, jobId, {
      phase: 'failed',
      status: 'failed',
      finishedAt: Date.now(),
      error: sanitizedErr,
    });
    appendSanitizedJobLog(logPath, 'error', { jobId, ...sanitizedErr });
    throw createOperationError('ASYNC_WORKER_SPAWN_FAILED', sanitizedErr.message, { jobId });
  }

  const pid = Number.isSafeInteger(Number(child?.pid)) && Number(child?.pid) > 0
    ? Number(child.pid)
    : null;

  if (typeof child?.on === 'function') {
    child.on('error', (err) => {
      const sanitizedErr = sanitizeErrorForExternal(err);
      try {
        updateCliAsyncJob(resolvedDataDir, jobId, {
          phase: 'failed',
          status: 'failed',
          finishedAt: Date.now(),
          error: sanitizedErr,
        });
      } catch {}
      appendSanitizedJobLog(logPath, 'error', { jobId, ...sanitizedErr });
    });
  }

  if (pid !== null) {
    updateCliAsyncJob(resolvedDataDir, jobId, { pid });
  }

  appendSanitizedJobLog(logPath, 'queued', {
    jobId,
    kind,
    operationId,
    pid,
  });

  if (typeof child?.unref === 'function') {
    child.unref();
  }

  return {
    async: true,
    jobId,
    kind,
    operationId,
    pid,
    phase: 'queued',
    status: 'queued',
    logPath,
    createdAt,
  };
}

/**
 * Extract terminal counts from a sanitized operation result object if available.
 * @param {unknown} result
 * @param {{ total: number; completed: number; succeeded: number; skipped: number; failed: number; cancelled: number }} fallback
 */
function extractSummaryCounts(result, fallback) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { ...fallback };
  }
  const obj = /** @type {Record<string, any>} */ (result);
  const summary = obj.summary && typeof obj.summary === 'object' ? obj.summary : obj;

  const succeeded = Number.isFinite(Number(summary.succeeded))
    ? Math.max(0, Math.floor(Number(summary.succeeded)))
    : fallback.succeeded;
  const skipped = Number.isFinite(Number(summary.skipped))
    ? Math.max(0, Math.floor(Number(summary.skipped)))
    : fallback.skipped;
  const failed = Number.isFinite(Number(summary.failed))
    ? Math.max(0, Math.floor(Number(summary.failed)))
    : fallback.failed;
  const cancelled = Number.isFinite(Number(summary.cancelled))
    ? Math.max(0, Math.floor(Number(summary.cancelled)))
    : fallback.cancelled;

  const sumDone = succeeded + skipped + failed + cancelled;
  const totalCandidate = Number(summary.total ?? summary.totalMatched ?? summary.requested);
  const total = Number.isFinite(totalCandidate) && totalCandidate >= sumDone
    ? Math.floor(totalCandidate)
    : Math.max(fallback.total, sumDone);
  const completed = Math.max(fallback.completed, sumDone);

  return {
    total,
    completed,
    succeeded,
    skipped,
    failed,
    cancelled,
  };
}

/**
 * Run a persisted detached CLI async job inside the background worker process.
 *
 * Lifecycle:
 * - Reads the persisted job from `<dataDir>/paperquay-jobs.sqlite`.
 * - Updates `pid = process.pid`, `phase = 'running'`, and starts a 5s heartbeat
 *   timer + 500ms `cancel_requested` poll timer.
 * - Executes the operation via the unified `OperationCatalog` with `async: false`,
 *   streaming sanitized JSONL progress lines to `logPath` and updating SQLite counts.
 * - Persists terminal `completed` / `cancelled` / `failed` state with sanitized
 *   `result_json` or `error_json`, clears timers, and closes the service cleanly.
 *
 * @param {{
 *   jobId: string;
 *   dataDir: string;
 *   catalog?: import('../core/operationCatalog.cjs').OperationCatalog;
 *   serviceFactory?: (opts: { dataDir: string; allowParallelWrite?: boolean }) => any;
 *   service?: any;
 *   heartbeatIntervalMs?: number;
 *   cancelPollIntervalMs?: number;
 * }} options
 * @returns {Promise<{
 *   exitCode: number;
 *   jobId: string;
 *   phase: string;
 *   result?: Record<string, any> | null;
 *   error?: Record<string, any> | null;
 * }>}
 */
async function runDetachedCliAsyncWorker(options) {
  const jobId = cleanString(options?.jobId);
  const dataDir = cleanString(options?.dataDir);
  if (!jobId || !dataDir) {
    return {
      exitCode: CLI_EXIT_CODES.INVALID_ARGS,
      jobId,
      phase: 'failed',
      error: {
        code: 'INVALID_ARGS',
        message: 'Internal job worker requires both --job-id and --data-dir.',
      },
    };
  }

  const resolvedDataDir = path.resolve(dataDir);
  const job = getCliAsyncJob(resolvedDataDir, jobId, {
    checkLiveness: false,
    includeArgs: true,
  });

  if (!job) {
    return {
      exitCode: CLI_EXIT_CODES.ERROR,
      jobId,
      phase: 'failed',
      error: {
        code: 'JOB_NOT_FOUND',
        message: `Persisted async job not found: ${jobId}`,
      },
    };
  }

  const logPath = cleanString(job.logPath) || resolveCliJobLogPath(resolvedDataDir, jobId);

  if (job.cancelRequested) {
    const nowMs = Date.now();
    updateCliAsyncJob(resolvedDataDir, jobId, {
      pid: process.pid,
      phase: 'cancelled',
      status: 'cancelled',
      heartbeatAt: nowMs,
      finishedAt: nowMs,
    });
    appendSanitizedJobLog(logPath, 'result', {
      ok: false,
      jobId,
      phase: 'cancelled',
      reason: 'CANCELLED_BEFORE_START',
    });
    return {
      exitCode: CLI_EXIT_CODES.INTERRUPTED,
      jobId,
      phase: 'cancelled',
    };
  }

  const startMs = Date.now();
  updateCliAsyncJob(resolvedDataDir, jobId, {
    pid: process.pid,
    phase: 'running',
    status: 'running',
    heartbeatAt: startMs,
    updatedAt: startMs,
  });
  appendSanitizedJobLog(logPath, 'started', {
    jobId,
    kind: job.kind,
    operationId: job.operationId,
    pid: process.pid,
  });

  const controller = new AbortController();
  const heartbeatIntervalMs = Number.isFinite(Number(options?.heartbeatIntervalMs)) && Number(options?.heartbeatIntervalMs) > 0
    ? Math.floor(Number(options.heartbeatIntervalMs))
    : DEFAULT_HEARTBEAT_INTERVAL_MS;
  const cancelPollIntervalMs = Number.isFinite(Number(options?.cancelPollIntervalMs)) && Number(options?.cancelPollIntervalMs) > 0
    ? Math.floor(Number(options.cancelPollIntervalMs))
    : DEFAULT_CANCEL_POLL_INTERVAL_MS;

  let cancelNotified = false;
  const triggerAbort = (/** @type {string} */ reasonText) => {
    if (!controller.signal.aborted) {
      controller.abort(createOperationError('CANCELLED', reasonText, { jobId, exitCode: CLI_EXIT_CODES.INTERRUPTED }));
    }
    if (!cancelNotified) {
      cancelNotified = true;
      try {
        updateCliAsyncJob(resolvedDataDir, jobId, {
          phase: 'cancelling',
          status: 'cancelling',
          cancelRequested: true,
          heartbeatAt: Date.now(),
        });
      } catch {}
      appendSanitizedJobLog(logPath, 'progress', {
        jobId,
        stage: 'cancel',
        status: 'cancelling',
      });
    }
  };

  const onSigInt = () => triggerAbort(`Background job ${jobId} interrupted by SIGINT`);
  const onSigTerm = () => triggerAbort(`Background job ${jobId} interrupted by SIGTERM`);
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const heartbeatTimer = setInterval(() => {
    try {
      touchCliAsyncJobHeartbeat(resolvedDataDir, jobId, { pid: process.pid });
    } catch {}
  }, heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const cancelPollTimer = setInterval(() => {
    try {
      if (isCliAsyncJobCancelRequested(resolvedDataDir, jobId)) {
        triggerAbort(`Background job ${jobId} cancelled by user request`);
      }
    } catch {}
  }, cancelPollIntervalMs);
  cancelPollTimer.unref?.();

  /** @type {any} */
  let ownedService = null;
  const counts = {
    total: Number(job.total) || 0,
    completed: Number(job.completed) || 0,
    succeeded: Number(job.succeeded) || 0,
    skipped: Number(job.skipped) || 0,
    failed: Number(job.failed) || 0,
    cancelled: Number(job.cancelled) || 0,
  };

  try {
    const allowParallel = Boolean(job.metadata?.allowParallel === true);
    let activeService = options?.service || null;
    if (!activeService) {
      if (typeof options?.serviceFactory === 'function') {
        ownedService = options.serviceFactory({
          dataDir: resolvedDataDir,
          ...(allowParallel ? { allowParallelWrite: true } : {}),
        });
        activeService = ownedService;
      } else {
        const { PaperQuayKnowledgeService } = require('../mcp/knowledgeMcpService.cjs');
        ownedService = new PaperQuayKnowledgeService({
          dataDir: resolvedDataDir,
          ...(allowParallel ? { allowParallelWrite: true } : {}),
        });
        activeService = ownedService;
      }
    }

    const catalog = options?.catalog || require('../core/buildUnifiedCatalog.cjs').buildUnifiedCatalog();
    const execInput = {
      ...sanitizePersistedJobArgs(job.args),
      async: false,
    };

    /** @type {import('../core/operationCatalog.cjs').OperationContext} */
    const ctx = {
      service: activeService,
      transport: 'cli',
      signal: controller.signal,
      allowParallel,
      onProgress: (event) => {
        const rawPayload = event && typeof event === 'object' && 'payload' in event
          ? event.payload
          : event;
        const sanitizedPayload = stripSensitiveMineruFields(
          rawPayload && typeof rawPayload === 'object' ? rawPayload : { value: rawPayload },
        );

        if (sanitizedPayload && typeof sanitizedPayload === 'object' && !Array.isArray(sanitizedPayload)) {
          const p = /** @type {Record<string, any>} */ (sanitizedPayload);
          if (Number.isFinite(Number(p.total)) && Number(p.total) >= 0) {
            counts.total = Math.max(counts.total, Math.floor(Number(p.total)));
          }
          if (Number.isFinite(Number(p.completed)) && Number(p.completed) >= 0) {
            counts.completed = Math.max(counts.completed, Math.floor(Number(p.completed)));
          }
          if (Number.isFinite(Number(p.succeeded)) && Number(p.succeeded) >= 0) {
            counts.succeeded = Math.floor(Number(p.succeeded));
          }
          if (Number.isFinite(Number(p.skipped)) && Number(p.skipped) >= 0) {
            counts.skipped = Math.floor(Number(p.skipped));
          }
          if (Number.isFinite(Number(p.failed)) && Number(p.failed) >= 0) {
            counts.failed = Math.floor(Number(p.failed));
          }
          if (Number.isFinite(Number(p.cancelled)) && Number(p.cancelled) >= 0) {
            counts.cancelled = Math.floor(Number(p.cancelled));
          }
        }

        appendSanitizedJobLog(logPath, 'progress', /** @type {Record<string, unknown>} */ (sanitizedPayload));
        try {
          updateCliAsyncJob(resolvedDataDir, jobId, {
            heartbeatAt: Date.now(),
            total: counts.total,
            completed: counts.completed,
            succeeded: counts.succeeded,
            skipped: counts.skipped,
            failed: counts.failed,
            cancelled: counts.cancelled,
          });
        } catch {}
      },
    };

    const rawResult = await catalog.execute(job.operationId, ctx, execInput);
    const sanitizedResult = /** @type {Record<string, any>} */ (stripSensitiveMineruFields(rawResult));
    const finalCounts = extractSummaryCounts(sanitizedResult, counts);
    const wasCancelled = controller.signal.aborted || isCliAsyncJobCancelRequested(resolvedDataDir, jobId);

    let finalPhase = 'completed';
    /** @type {number} */
    let exitCode = CLI_EXIT_CODES.OK;
    if (wasCancelled) {
      finalPhase = 'cancelled';
      exitCode = CLI_EXIT_CODES.INTERRUPTED;
    } else if (
      finalCounts.failed > 0
      && finalCounts.succeeded === 0
      && finalCounts.skipped === 0
      && finalCounts.cancelled === 0
    ) {
      finalPhase = 'failed';
      exitCode = CLI_EXIT_CODES.ERROR;
    }

    const finishedAt = Date.now();
    updateCliAsyncJob(resolvedDataDir, jobId, {
      pid: process.pid,
      phase: finalPhase,
      status: finalPhase,
      heartbeatAt: finishedAt,
      finishedAt,
      total: finalCounts.total,
      completed: finalCounts.completed,
      succeeded: finalCounts.succeeded,
      skipped: finalCounts.skipped,
      failed: finalCounts.failed,
      cancelled: finalCounts.cancelled,
      result: sanitizedResult,
    });
    appendSanitizedJobLog(logPath, 'result', {
      ok: finalPhase === 'completed',
      jobId,
      phase: finalPhase,
      summary: finalCounts,
    });

    return {
      exitCode,
      jobId,
      phase: finalPhase,
      result: sanitizedResult,
    };
  } catch (error) {
    const sanitizedErr = sanitizeErrorForExternal(error);
    const wasCancelled = controller.signal.aborted
      || sanitizedErr.code === 'CANCELLED'
      || sanitizedErr.code === 'ABORTED'
      || sanitizedErr.code === 'INTERRUPTED'
      || isCliAsyncJobCancelRequested(resolvedDataDir, jobId);
    const finalPhase = wasCancelled ? 'cancelled' : 'failed';
    const exitCode = wasCancelled ? CLI_EXIT_CODES.INTERRUPTED : resolveCliExitCode(error);
    const finishedAt = Date.now();

    try {
      updateCliAsyncJob(resolvedDataDir, jobId, {
        pid: process.pid,
        phase: finalPhase,
        status: finalPhase,
        heartbeatAt: finishedAt,
        finishedAt,
        total: counts.total,
        completed: counts.completed,
        succeeded: counts.succeeded,
        skipped: counts.skipped,
        failed: counts.failed,
        cancelled: counts.cancelled,
        error: sanitizedErr,
      });
    } catch {}

    appendSanitizedJobLog(logPath, 'error', {
      jobId,
      phase: finalPhase,
      ...sanitizedErr,
    });

    return {
      exitCode,
      jobId,
      phase: finalPhase,
      error: sanitizedErr,
    };
  } finally {
    clearInterval(heartbeatTimer);
    clearInterval(cancelPollTimer);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    if (ownedService && typeof ownedService.close === 'function') {
      try {
        ownedService.close();
      } catch {}
    }
  }
}

module.exports = {
  DEFAULT_CANCEL_POLL_INTERVAL_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DETACHED_ASYNC_OPERATION_IDS,
  appendSanitizedJobLog,
  isDetachedAsyncOperation,
  parseInternalWorkerArgs,
  resolveAsyncJobKind,
  runDetachedCliAsyncWorker,
  sanitizePersistedJobArgs,
  spawnDetachedCliAsyncJob,
};
