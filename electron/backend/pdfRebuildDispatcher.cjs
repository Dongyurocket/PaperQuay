'use strict';

const INDEX_STATUSES = new Set([
  'unchanged', 'excluded', 'paused', 'waiting-attachment', 'rebuild-queued',
  'rebuild-running', 'rebuild-succeeded', 'rebuild-failed', 'rebuild-not-started',
]);

/**
 * @typedef {{paperId:string, primaryAttachmentId:string|null, sourceRevision:number, operationId:string,
 * runner?:((request:{paperId:string,primaryAttachmentId:string|null,sourceRevision:number,operationId:string})=>any)|null,
 * requested?:boolean, indexStatus?:string}} RebuildRequest
 */

/** @param {RebuildRequest} input */
async function dispatchRebuild(input) {
  const request = {
    paperId: input.paperId,
    primaryAttachmentId: input.primaryAttachmentId,
    sourceRevision: input.sourceRevision,
    operationId: input.operationId,
  };
  if (input.requested === false) {
    const indexStatus = normalizeIndexStatus(input.indexStatus, 'unchanged');
    return { rebuild: { requested: false, status: 'not-requested', taskId: null, reason: null }, indexStatus };
  }
  if (typeof input.runner !== 'function') return unavailable();

  let result;
  try {
    result = await input.runner(request);
  } catch (error) {
    return {
      rebuild: { requested: true, status: 'failed', taskId: null, reason: errorCode(error, 'REBUILD_RUNNER_FAILED') },
      indexStatus: 'rebuild-failed',
    };
  }
  if (!result || result.accepted === false || result.status === 'not-started') return unavailable();

  const statuses = new Set(['queued', 'running', 'succeeded', 'failed']);
  const status = statuses.has(result.status) ? result.status : 'queued';
  return {
    rebuild: {
      requested: true,
      status,
      taskId: typeof result.taskId === 'string' ? result.taskId : null,
      reason: result.reason == null ? null : String(result.reason),
    },
    indexStatus: `rebuild-${status}`,
  };
}

function unavailable() {
  return {
    rebuild: { requested: true, status: 'not-started', taskId: null, reason: 'REBUILD_RUNNER_UNAVAILABLE' },
    indexStatus: 'rebuild-not-started',
  };
}

/** @param {unknown} value @param {string} fallback */
function normalizeIndexStatus(value, fallback) {
  return typeof value === 'string' && INDEX_STATUSES.has(value) ? value : fallback;
}

/** @param {any} error @param {string} fallback */
function errorCode(error, fallback) {
  return typeof error?.code === 'string' && error.code ? error.code : fallback;
}

module.exports = { dispatchRebuild };
