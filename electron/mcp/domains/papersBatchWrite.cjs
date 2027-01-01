'use strict';

const fs = require('node:fs');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { UPDATABLE_PAPER_FIELDS } = require('../../backend/paperMetadataFields.cjs');
const { createOperationError, createProgressEvent, defineOperation } = require('../../core/operationCatalog.cjs');
const {
  cleanString,
  isVersionRequiredWrite,
  readExpectedVersions,
} = require('./shared.cjs');

const MAX_BATCH_PAPER_MUTATIONS = 200;

/** @returns {any} */
function loadRagStoreModule() {
  return require('../../backend/ragStore.cjs');
}

/** @returns {any} */
function loadLibraryDomain() {
  return require('../../shared/libraryDomain.cjs');
}

/**
 * Best-effort cleanup of in-flight staged RAG rebuild blobs for papers newly excluded
 * from the local knowledge base (`ragEnabled: false`), matching desktop `ragMembership.cjs`.
 * Preserves existing committed RAG indexes per ADR-0003.
 * @param {any} service
 * @param {string[]} paperIds
 * @param {string} [contextLabel]
 */
function discardStagedRebuildsForExcludedPapers(service, paperIds, contextLabel = 'exclusion') {
  const uniqueIds = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (uniqueIds.length === 0) return;
  if (!service?.appPaths?.ragDatabasePath || !fs.existsSync(service.appPaths.ragDatabasePath)) return;

  /** @type {any} */
  let ragStore = null;
  try {
    ragStore = loadRagStoreModule().createRagStore(service.appPaths, {
      skipOrphanStagingCleanup: true,
      deferVectorBackfill: true,
    });
    for (const paperId of uniqueIds) {
      try {
        ragStore.discardStagedRebuild({ documentKey: paperId });
      } catch {}
    }
  } catch (error) {
    console.warn(`[PaperQuay MCP] Failed to discard staged RAG rebuilds after ${contextLabel}:`, error);
  } finally {
    try {
      ragStore?.close();
    } catch {}
  }
}

/**
 * 批量无损切换文献的 RAG 知识库成员资格（仅切 rag_enabled，保留已有向量索引、PDF、MinerU 与笔记）。
 * 单事务原子提交，任一版本冲突整批回滚。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function setPapersRagEnabled(service, {
  paperIds = [],
  ragEnabled,
  expectedUpdatedAt,
} = {}) {
  if (typeof ragEnabled !== 'boolean') {
    throw new Error('ragEnabled must be a boolean');
  }
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
  if (ids.length > MAX_BATCH_PAPER_MUTATIONS) {
    throw new Error(`At most ${MAX_BATCH_PAPER_MUTATIONS} papers can be updated per call`);
  }

  const guard = service.writeGuard;
  const expectedVersions = readExpectedVersions(expectedUpdatedAt, ids);
  const store = service.getLibraryStore();

  const updated = store.applyPaperChanges({
    requireVersion: isVersionRequiredWrite(guard),
    changes: ids.map((targetId) => ({
      paperId: targetId,
      expectedUpdatedAt: expectedVersions?.get(targetId),
      ragEnabled,
      change: null,
    })),
  }).map((/** @type {any} */ paper) => ({
    id: paper.id,
    title: paper.title,
    ragEnabled: paper.ragEnabled !== false,
    updatedAt: paper.updatedAt,
  }));

  if (!ragEnabled) {
    discardStagedRebuildsForExcludedPapers(service, ids, 'set_papers_rag_enabled');
  }

  return {
    updated,
    total: updated.length,
  };
}

/**
 * 批量增量更新元数据、标签（addTags/removeTags）与无损 RAG 成员资格。
 * 前置校验所有条目后进入单事务原子提交，任一 PAPER_CONFLICT 或未知文献整批回滚。
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
function batchUpdatePapers(service, {
  items = [],
} = {}, ctx = {}) {
  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };

  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('items must be a non-empty array');
  }
  if (items.length > MAX_BATCH_PAPER_MUTATIONS) {
    throw new Error(`At most ${MAX_BATCH_PAPER_MUTATIONS} items can be updated per call`);
  }

  const batchPatchAllowed = [...UPDATABLE_PAPER_FIELDS, 'keywords', 'authors', 'tags', 'isFavorite', 'ragEnabled'];
  /** @type {Set<string>} */
  const seenPaperIds = new Set();
  /** @type {Array<{ paperId: string; expectedUpdatedAt?: number; ragEnabled?: boolean; metadataPatch: Record<string, any> | null }>} */
  const prepared = [];

  for (let index = 0; index < items.length; index += 1) {
    if (signal?.aborted) {
      throw createOperationError('ABORTED', 'Batch paper update was aborted', { exitCode: 130 });
    }
    const item = items[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`items[${index}] must be an object`);
    }
    const targetId = canonicalPaperId(item.paperId);
    if (!targetId) throw new Error(`items[${index}].paperId is required`);
    if (seenPaperIds.has(targetId)) {
      throw new Error(`Duplicate paperId in batch_update_papers: ${targetId}`);
    }
    seenPaperIds.add(targetId);

    const allowedItemKeys = new Set(['paperId', 'expectedUpdatedAt', 'addTags', 'removeTags', 'patch']);
    const unknownItemKeys = Object.keys(item).filter((key) => !allowedItemKeys.has(key));
    if (unknownItemKeys.length > 0) {
      throw new Error(`items[${index}] has unsupported keys: ${unknownItemKeys.join(', ')}`);
    }

    const patch = item.patch === undefined ? {} : item.patch;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error(`items[${index}].patch must be an object`);
    }
    const unknownPatchKeys = Object.keys(patch).filter((key) => !batchPatchAllowed.includes(key));
    if (unknownPatchKeys.length > 0) {
      throw new Error(`items[${index}].patch has unsupported fields: ${unknownPatchKeys.join(', ')}`);
    }

    const hasAddTags = item.addTags !== undefined;
    const hasRemoveTags = item.removeTags !== undefined;
    if (hasAddTags && (!Array.isArray(item.addTags) || item.addTags.some((/** @type {unknown} */ v) => typeof v !== 'string'))) {
      throw new Error(`items[${index}].addTags must be an array of strings`);
    }
    if (hasRemoveTags && (!Array.isArray(item.removeTags) || item.removeTags.some((/** @type {unknown} */ v) => typeof v !== 'string'))) {
      throw new Error(`items[${index}].removeTags must be an array of strings`);
    }
    if (patch.tags !== undefined && (hasAddTags || hasRemoveTags)) {
      throw new Error(`items[${index}]: patch.tags cannot be combined with addTags or removeTags`);
    }

    const hasRagEnabled = Object.prototype.hasOwnProperty.call(patch, 'ragEnabled');
    if (hasRagEnabled && typeof patch.ragEnabled !== 'boolean') {
      throw new Error(`items[${index}].patch.ragEnabled must be a boolean`);
    }

    const { ragEnabled, ...restPatch } = patch;
    /** @type {Record<string, any>} */
    const metadataPatch = { ...restPatch };
    if (hasAddTags) metadataPatch.addTags = item.addTags;
    if (hasRemoveTags) metadataPatch.removeTags = item.removeTags;

    const hasMetadataPatch = Object.keys(metadataPatch).length > 0;
    if (!hasMetadataPatch && !hasRagEnabled) {
      throw new Error(`items[${index}] must specify at least one change in addTags, removeTags, or patch`);
    }

    prepared.push({
      paperId: targetId,
      expectedUpdatedAt: item.expectedUpdatedAt,
      ragEnabled: hasRagEnabled ? ragEnabled : undefined,
      metadataPatch: hasMetadataPatch ? metadataPatch : null,
    });
  }

  if (signal?.aborted) {
    throw createOperationError('ABORTED', 'Batch paper update was aborted', { exitCode: 130 });
  }
  emitProgress({
    completed: 0,
    total: prepared.length,
    stage: 'validate',
    status: 'completed',
  });

  const { applyPaperMetadataPatch } = loadLibraryDomain();
  const guard = service.writeGuard;
  const store = service.getLibraryStore();

  const updated = store.applyPaperChanges({
    requireVersion: isVersionRequiredWrite(guard),
    changes: prepared.map((entry) => ({
      paperId: entry.paperId,
      expectedUpdatedAt: entry.expectedUpdatedAt,
      ragEnabled: entry.ragEnabled,
      change: entry.metadataPatch
        ? /** @param {any} paper */ (paper) => {
          applyPaperMetadataPatch(paper, entry.metadataPatch);
        }
        : null,
    })),
  }).map((/** @type {any} */ paper) => ({
    id: paper.id,
    title: paper.title,
    titleZh: paper.titleZh ?? null,
    year: paper.year ?? null,
    doi: paper.doi ?? null,
    tier: paper.tier ?? null,
    categoryIds: paper.categoryIds ?? [],
    tags: (paper.tags ?? []).map((/** @type {any} */ t) => t.name),
    ragEnabled: paper.ragEnabled !== false,
    updatedAt: paper.updatedAt,
  }));

  for (let i = 0; i < updated.length; i += 1) {
    emitProgress({
      completed: i + 1,
      total: updated.length,
      currentId: updated[i].id,
      stage: 'update',
      status: 'succeeded',
    });
  }

  const excludedPaperIds = prepared
    .filter((entry) => entry.ragEnabled === false)
    .map((entry) => entry.paperId);
  if (excludedPaperIds.length > 0) {
    discardStagedRebuildsForExcludedPapers(service, excludedPaperIds, 'batch_update_papers');
  }

  return {
    updated,
    total: updated.length,
  };
}

/**
 * 批量分配/移除/重设非系统分类。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function setPaperCategories(service, {
  paperIds = [],
  add = [],
  remove = [],
  replace,
  expectedUpdatedAt,
} = {}) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
  if (ids.length > MAX_BATCH_PAPER_MUTATIONS) {
    throw new Error(`At most ${MAX_BATCH_PAPER_MUTATIONS} papers can be updated per call`);
  }
  /** @param {unknown} value */
  const cleanIdList = (value) => [...new Set((Array.isArray(value) ? value : []).map(cleanString).filter(Boolean))];
  const addIds = cleanIdList(add);
  const removeIds = cleanIdList(remove);
  const replaceIds = replace === undefined ? null : cleanIdList(replace);
  if (replaceIds && (addIds.length > 0 || removeIds.length > 0)) {
    throw new Error('replace cannot be combined with add/remove');
  }
  if (!replaceIds && addIds.length === 0 && removeIds.length === 0) {
    throw new Error('Provide add, remove, or replace with at least one category ID');
  }

  const guard = service.writeGuard;
  const expectedVersions = readExpectedVersions(expectedUpdatedAt, ids);
  const store = service.getLibraryStore();
  const categories = store.listCategoriesWithCounts();
  const requestedIds = [...new Set(replaceIds ?? [...addIds, ...removeIds])];
  for (const categoryId of requestedIds) {
    const category = categories.find((/** @type {any} */ item) => item.id === categoryId);
    if (!category) throw new Error(`Category does not exist: ${categoryId}`);
    if (category.isSystem) {
      throw new Error(`系统分类不可手动分配: ${category.name} (${categoryId})。收藏请使用 update_paper 的 isFavorite 字段。`);
    }
  }

  const updated = store.applyPaperChanges({
    requireVersion: isVersionRequiredWrite(guard),
    changes: ids.map((targetId) => ({
      paperId: targetId,
      expectedUpdatedAt: expectedVersions?.get(targetId),
      /** @param {any} paper */
      change(paper) {
        let next = replaceIds ? [...replaceIds] : [...(paper.categoryIds || [])];
        for (const categoryId of addIds) {
          if (!next.includes(categoryId)) next.push(categoryId);
        }
        next = next.filter((categoryId) => !removeIds.includes(categoryId));
        paper.categoryIds = next;
      },
    })),
  }).map((/** @type {any} */ paper) => ({
    id: paper.id,
    title: paper.title,
    categoryIds: paper.categoryIds ?? [],
    updatedAt: paper.updatedAt,
  }));

  return { updated, total: updated.length };
}

/**
 * 按非系统分类（含全部后代分类）单事务无损切换 RAG 成员资格，不删已有索引；回传 sharedPaperCount。
 * 对齐桌面端 `library_set_category_rag_membership`。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function setCategoryRagEnabled(service, {
  categoryId = '',
  ragEnabled,
  expectedUpdatedAt,
  allowWhileAppRunning,
} = {}) {
  if (!service.writeGuard && typeof service.assertWritable === 'function') {
    service.assertWritable(allowWhileAppRunning === true, { writeClass: 'B' });
  }
  const cleanCategoryId = cleanString(categoryId);
  if (!cleanCategoryId) {
    throw new Error('categoryId is required');
  }
  if (typeof ragEnabled !== 'boolean') {
    throw new Error('ragEnabled must be a boolean');
  }

  const guard = service.writeGuard;
  const store = service.getLibraryStore();
  const scope = store.listCategorySubtreePaperScope(cleanCategoryId);

  if (scope.paperIds.length === 0) {
    return {
      categoryId: scope.categoryId,
      categoryName: scope.categoryName,
      categoryIds: scope.categoryIds,
      ragEnabled,
      totalPapers: 0,
      updatedCount: 0,
      sharedPaperCount: 0,
      sharedPaperIds: [],
      updated: [],
    };
  }

  const expectedVersions = readExpectedVersions(expectedUpdatedAt, scope.paperIds);
  const updated = store.applyPaperChanges({
    requireVersion: isVersionRequiredWrite(guard),
    changes: scope.paperIds.map((/** @type {string} */ targetId) => ({
      paperId: targetId,
      expectedUpdatedAt: expectedVersions?.get(targetId),
      ragEnabled,
      change: null,
    })),
  }).map((/** @type {any} */ paper) => ({
    id: paper.id,
    title: paper.title,
    ragEnabled: paper.ragEnabled !== false,
    updatedAt: paper.updatedAt,
  }));

  if (!ragEnabled) {
    discardStagedRebuildsForExcludedPapers(service, scope.paperIds, 'category exclusion');
  }

  if (updated.length > 0) {
    service.recordMutation?.();
  }

  return {
    categoryId: scope.categoryId,
    categoryName: scope.categoryName,
    categoryIds: scope.categoryIds,
    ragEnabled,
    totalPapers: scope.paperIds.length,
    updatedCount: updated.length,
    sharedPaperCount: scope.sharedPaperIds.length,
    sharedPaperIds: scope.sharedPaperIds,
    updated,
  };
}

const SET_CATEGORY_RAG_ENABLED_SCHEMA = {
  type: 'object',
  required: ['categoryId', 'ragEnabled'],
  properties: {
    categoryId: {
      type: 'string',
      description: 'Non-system category ID (includes all descendant categories).',
    },
    ragEnabled: {
      type: 'boolean',
      description: 'true to include all papers in the category subtree in RAG; false to exclude them losslessly.',
    },
    expectedUpdatedAt: {
      type: ['number', 'object'],
      description: 'Optional version snapshot (single number or { [paperId]: updatedAt }) required in strict parallel mode.',
    },
    allowWhileAppRunning: {
      type: 'boolean',
      default: false,
      description: 'Allow a checked parallel write while PaperQuay desktop is running (default false).',
    },
  },
};

const SET_CATEGORY_RAG_ENABLED_OPERATION = defineOperation({
  operationId: 'category.set_rag_enabled',
  domain: 'papersWrite',
  readOnly: false,
  writeClass: 'B',
  inputSchema: SET_CATEGORY_RAG_ENABLED_SCHEMA,
  mcpMeta: {
    name: 'set_category_rag_enabled',
    description:
      'Losslessly toggle RAG membership (ragEnabled) for every paper in a non-system category and all its descendant categories in a single transaction, preserving existing RAG indexes and returning sharedPaperCount.',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    profiles: ['full'],
  },
  cliMeta: {
    path: ['category', 'rag'],
    summary: 'Toggle RAG membership for a category subtree in one transaction',
    supportsJsonl: false,
  },
  handler: (ctx, input) => setCategoryRagEnabled(ctx.service, /** @type {Record<string, any>} */ (input || {})),
});

const SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION = Object.freeze({
  name: 'set_category_rag_enabled',
  domain: 'papersWrite',
  method: 'setCategoryRagEnabled',
  writeClass: 'B',
  conditional: true,
  annotations: SET_CATEGORY_RAG_ENABLED_OPERATION.mcpMeta.annotations,
  description: SET_CATEGORY_RAG_ENABLED_OPERATION.mcpMeta.description,
  inputSchema: SET_CATEGORY_RAG_ENABLED_SCHEMA,
});

module.exports = {
  MAX_BATCH_PAPER_MUTATIONS,
  SET_CATEGORY_RAG_ENABLED_OPERATION,
  SET_CATEGORY_RAG_ENABLED_SCHEMA,
  SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION,
  batchUpdatePapers,
  discardStagedRebuildsForExcludedPapers,
  setCategoryRagEnabled,
  setPaperCategories,
  setPapersRagEnabled,
};
