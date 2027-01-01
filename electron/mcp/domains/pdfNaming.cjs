'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, createProgressEvent } = require('../../core/operationCatalog.cjs');
const { loadLibraryFromDb } = require('../../backend/libraryDatabaseStore.cjs');
const { normalizeLibrary } = require('../../backend/libraryStore.cjs');
const { buildPdfAssetNamePlan } = require('../../backend/pdfAssetGovernance.cjs');
const {
  applyPdfAssetNamePlan,
  rollbackPdfAssetOperation,
} = require('../../backend/pdfAssetRenameExecutor.cjs');
const { assertRecordVersion, cleanString, isVersionRequiredWrite } = require('./shared.cjs');

/** @param {unknown} values */
function normalizePaperIdList(values) {
  if (!Array.isArray(values)) return undefined;
  const list = [...new Set(values.map((value) => canonicalPaperId(value)).filter(Boolean))];
  return list.length > 0 ? list : undefined;
}

/** @param {unknown} values */
function normalizeStringList(values) {
  if (!Array.isArray(values)) return undefined;
  const list = [...new Set(values.map((value) => cleanString(value)).filter(Boolean))];
  return list.length > 0 ? list : undefined;
}

/**
 * Read-only preview of PDF (original & translated) filename normalization.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function previewPdfFilenameNormalization(service, options = {}) {
  const db = service.getLibraryDb();
  let library;
  if (!db) {
    library = normalizeLibrary({}, service.appPaths);
  } else {
    try {
      library = loadLibraryFromDb(db, service.appPaths, normalizeLibrary);
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  const paperIds = normalizePaperIdList(options.paperIds);
  const attachmentIds = normalizeStringList(options.attachmentIds);
  const roles = normalizeStringList(options.roles);
  const overrideConfig = options.overrideConfig && typeof options.overrideConfig === 'object'
    ? options.overrideConfig
    : null;
  const rawLimit = Number(options.limit);
  const limit = Number.isInteger(rawLimit) && rawLimit > 0
    ? Math.min(rawLimit, 500)
    : 100;

  const plan = buildPdfAssetNamePlan(library, {
    ...(paperIds ? { paperIds } : {}),
    ...(attachmentIds ? { attachmentIds } : {}),
    ...(roles ? { roles } : {}),
    ...(overrideConfig ? { overrideConfig } : {}),
    appPaths: service.appPaths,
    detectSiblingJson: Boolean(options.detectSiblingJson),
  });

  return {
    createdAt: plan.createdAt,
    namingVersion: plan.namingVersion,
    planHash: plan.planHash,
    config: plan.config,
    summary: plan.summary,
    totalOperations: plan.operations.length,
    returnedOperations: Math.min(limit, plan.operations.length),
    truncated: plan.operations.length > limit,
    operations: plan.operations.slice(0, limit),
  };
}

/**
 * Execute or roll back PDF filename normalization under MCP write guardrails.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
async function normalizePdfFilenames(service, options = {}, ctx = {}) {
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };
  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'PDF filename normalization was aborted', { exitCode: 130 });
  }

  const {
    planHash = '',
    attachmentIds,
    paperIds,
    roles,
    overrideConfig = null,
    rollbackOperationId = '',
    expectedPaperVersions = null,
  } = options || {};

  const guard = service.writeGuard;
  const store = service.getLibraryStore();
  const cleanRollbackId = cleanString(rollbackOperationId);

  if (cleanRollbackId) {
    const existingOp = typeof store.getPdfAssetOperation === 'function'
      ? store.getPdfAssetOperation(cleanRollbackId)
      : null;
    if (!existingOp) {
      throw new Error(`未找到 PDF 改名操作：${cleanRollbackId}`);
    }
    if (isVersionRequiredWrite(guard)) {
      const versionMap = expectedPaperVersions && typeof expectedPaperVersions === 'object'
        ? expectedPaperVersions
        : {};
      const affectedPaperIds = [...new Set([
        ...(Array.isArray(existingOp.progress?.items) ? existingOp.progress.items : []),
        ...(Array.isArray(existingOp.plan?.items) ? existingOp.plan.items : []),
      ].map((item) => cleanString(item?.paperId)).filter(Boolean))];
      for (const targetPaperId of affectedPaperIds) {
        if (signal?.aborted) {
          throw createOperationError('ABORTED', 'PDF filename rollback was aborted', { exitCode: 130 });
        }
        const paper = store.getPaper(targetPaperId);
        if (!paper) continue;
        assertRecordVersion('paper', targetPaperId, versionMap[targetPaperId], paper.updatedAt, true);
      }
    }

    if (signal?.aborted) {
      throw createOperationError('ABORTED', 'PDF filename rollback was aborted', { exitCode: 130 });
    }
    emitProgress({
      completed: 0,
      total: 1,
      currentId: cleanRollbackId,
      stage: 'rollback',
      status: 'running',
    });

    const rollbackResult = await rollbackPdfAssetOperation({
      store,
      appPaths: service.appPaths,
      operationId: cleanRollbackId,
    });
    if (rollbackResult.rolledBackCount > 0) {
      service.recordMutation();
    }

    const rollbackItems = Array.isArray(rollbackResult.items) ? rollbackResult.items : [];
    if (rollbackItems.length > 0) {
      for (let i = 0; i < rollbackItems.length; i += 1) {
        const item = rollbackItems[i];
        emitProgress({
          completed: i + 1,
          total: rollbackItems.length,
          currentId: cleanString(item?.attachmentId || item?.paperId) || cleanRollbackId,
          stage: 'rollback',
          status: cleanString(item?.state) || 'completed',
        });
      }
    } else {
      emitProgress({
        completed: 1,
        total: 1,
        currentId: cleanRollbackId,
        stage: 'rollback',
        status: cleanString(rollbackResult.status) || 'completed',
      });
    }

    return {
      mode: 'rollback',
      operationId: rollbackResult.operationId,
      status: rollbackResult.status,
      rolledBackCount: rollbackResult.rolledBackCount,
      conflictCount: rollbackResult.conflictCount,
      failedCount: rollbackResult.failedCount,
      pathMap: rollbackResult.pathMap,
      updatedPapers: rollbackResult.updatedPapers.map((/** @type {any} */ paper) => ({
        id: paper.id,
        title: paper.title,
        updatedAt: paper.updatedAt,
      })),
      items: rollbackResult.items,
    };
  }

  const cleanPlanHash = cleanString(planHash);
  if (!cleanPlanHash) {
    throw new Error('planHash is required (call preview_pdf_filename_normalization first) or provide rollbackOperationId');
  }

  const normalizedPaperIds = normalizePaperIdList(paperIds);
  const normalizedAttachmentIds = normalizeStringList(attachmentIds);
  const normalizedRoles = normalizeStringList(roles);
  const scope = {
    ...(normalizedPaperIds ? { paperIds: normalizedPaperIds } : {}),
    ...(normalizedRoles ? { roles: normalizedRoles } : {}),
  };

  if (isVersionRequiredWrite(guard)) {
    const preview = buildPdfAssetNamePlan(store.load(), {
      ...scope,
      ...(overrideConfig && typeof overrideConfig === 'object' ? { overrideConfig } : {}),
      appPaths: service.appPaths,
    });
    const selectedSet = normalizedAttachmentIds ? new Set(normalizedAttachmentIds) : null;
    const targetedPaperIds = [...new Set(
      preview.operations
        .filter((op) => op.executionStatus === 'rename' && (!selectedSet || selectedSet.has(op.attachmentId)))
        .map((op) => op.paperId),
    )];
    const versionMap = expectedPaperVersions && typeof expectedPaperVersions === 'object'
      ? expectedPaperVersions
      : {};
    for (const targetPaperId of targetedPaperIds) {
      if (signal?.aborted) {
        throw createOperationError('ABORTED', 'PDF filename normalization was aborted', { exitCode: 130 });
      }
      const paper = store.getPaper(targetPaperId);
      if (!paper) throw new Error(`Paper does not exist: ${targetPaperId}`);
      assertRecordVersion('paper', targetPaperId, versionMap[targetPaperId], paper.updatedAt, true);
    }
  }

  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'PDF filename normalization was aborted', { exitCode: 130 });
  }
  emitProgress({
    completed: 0,
    total: normalizedAttachmentIds?.length || 1,
    stage: 'rename',
    status: 'running',
  });

  const applyResult = await applyPdfAssetNamePlan({
    store,
    appPaths: service.appPaths,
    planHash: cleanPlanHash,
    attachmentIds: normalizedAttachmentIds ?? null,
    scope,
    overrideConfig: overrideConfig && typeof overrideConfig === 'object' ? overrideConfig : null,
  });

  if (applyResult.renamedCount > 0) {
    service.recordMutation();
  }

  const applyItems = Array.isArray(applyResult.items) ? applyResult.items : [];
  if (applyItems.length > 0) {
    for (let i = 0; i < applyItems.length; i += 1) {
      const item = applyItems[i];
      emitProgress({
        completed: i + 1,
        total: applyItems.length,
        currentId: cleanString(item?.attachmentId || item?.paperId) || applyResult.operationId,
        stage: 'rename',
        status: cleanString(item?.state) || 'completed',
      });
    }
  } else {
    emitProgress({
      completed: 1,
      total: 1,
      currentId: applyResult.operationId,
      stage: 'rename',
      status: cleanString(applyResult.status) || 'completed',
    });
  }

  return {
    mode: 'apply',
    operationId: applyResult.operationId,
    status: applyResult.status,
    renamedCount: applyResult.renamedCount,
    skippedCount: applyResult.skippedCount,
    failedCount: applyResult.failedCount,
    pathMap: applyResult.pathMap,
    updatedPapers: applyResult.updatedPapers.map((/** @type {any} */ paper) => ({
      id: paper.id,
      title: paper.title,
      updatedAt: paper.updatedAt,
    })),
    items: applyResult.items,
  };
}

module.exports = {
  normalizePdfFilenames,
  previewPdfFilenameNormalization,
};
