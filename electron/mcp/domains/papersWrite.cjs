'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { createOperationError, createProgressEvent } = require('../../core/operationCatalog.cjs');
const { UPDATABLE_PAPER_FIELDS } = require('../../backend/paperMetadataFields.cjs');
const { id, now, safeFileName, fileNameFromPath, hashBytes, isPdf } = require('../../backend/utils.cjs');
const {
  cleanString,
  isRealManagedFilePathSync,
  isVersionRequiredWrite,
  openReadOnlyDb,
} = require('./shared.cjs');

const {
  SET_CATEGORY_RAG_ENABLED_OPERATION,
  SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION,
  batchUpdatePapers,
  discardStagedRebuildsForExcludedPapers,
  setCategoryRagEnabled,
  setPaperCategories,
  setPapersRagEnabled,
} = require('./papersBatchWrite.cjs');

/** @returns {any} */
function loadPdfNamingEngine() {
  return require('../../shared/pdfNamingEngine.cjs');
}

/** @returns {any} */
function loadLibraryDomain() {
  return require('../../shared/libraryDomain.cjs');
}

/** @returns {any} */
function loadLibraryDatabaseStore() {
  return require('../../backend/libraryDatabaseStore.cjs');
}

/** @returns {any} */
function loadRagStore() {
  return require('../../backend/ragStore.cjs');
}

/**
 * 与 library_import_pdfs 对齐：查重 → 复制/移动/引用 → 建记录。
 * @param {any} service
 * @param {Record<string, any>} [options]
 * @param {{ signal?: AbortSignal; onProgress?: Function; transport?: string }} [ctx]
 */
function importPdfs(service, {
  paths = [],
  metadata = {},
  targetCategoryId = '',
  categoryName = '',
  importMode = '',
  ragEnabled,
} = {}, ctx = {}) {
  const sourcePaths = (Array.isArray(paths) ? paths : []).map(cleanString).filter(Boolean);
  if (sourcePaths.length === 0) {
    throw new Error('paths must be a non-empty array of local PDF file paths');
  }
  if (ragEnabled !== undefined && typeof ragEnabled !== 'boolean') {
    throw new Error('ragEnabled must be a boolean when provided');
  }
  const metadataByPath = metadata && typeof metadata === 'object' ? metadata : {};
  const wantedCategoryId = cleanString(targetCategoryId);
  const wantedCategoryName = cleanString(categoryName);
  if (wantedCategoryId && wantedCategoryName) {
    throw new Error('targetCategoryId and categoryName are mutually exclusive');
  }
  const mode = cleanString(importMode).toLowerCase();
  if (mode && !['copy', 'move', 'keep'].includes(mode)) {
    throw new Error(`importMode must be one of: copy, move, keep (got: ${importMode})`);
  }

  const store = service.getLibraryStore();
  const {
    buildImportedAttachmentFileName,
    buildImportedPaperRecord,
    findDuplicatePaper,
  } = loadLibraryDomain();

  const snapshot = store.load();
  const settings = snapshot.settings || {};
  const storageDir = settings.storageDir || path.join(service.appPaths.dataDir, 'paperquay-data');
  fs.mkdirSync(storageDir, { recursive: true });

  /** @type {string | null} */
  let resolvedCategoryId = null;
  /** @type {Record<string, any> | null} */
  let resolvedCategory = null;
  if (wantedCategoryId) {
    const target = snapshot.categories.find((/** @type {any} */ item) => item.id === wantedCategoryId);
    if (!target) throw new Error(`Category does not exist: ${wantedCategoryId}`);
    if (target.isSystem) {
      throw new Error(`系统分类由应用自动维护，不能作为导入目标分类: ${target.name} (${wantedCategoryId})`);
    }
    resolvedCategoryId = target.id;
    resolvedCategory = target;
  } else if (wantedCategoryName) {
    const existing = snapshot.categories.find(
      (/** @type {any} */ item) => !item.isSystem && item.parentId === null
        && item.name.toLowerCase() === wantedCategoryName.toLowerCase(),
    );
    if (existing) {
      resolvedCategoryId = existing.id;
      resolvedCategory = existing;
    } else {
      const category = store.saveCategory({
        id: id('cat'),
        name: wantedCategoryName,
        parentId: null,
        sortOrder: snapshot.categories.filter((/** @type {any} */ item) => item.parentId === null && !item.isSystem).length,
        isSystem: false,
        systemKey: null,
        defaultRagEnabled: true,
        createdAt: now(),
        updatedAt: now(),
      });
      snapshot.categories.push(category);
      resolvedCategoryId = category.id;
      resolvedCategory = category;
    }
  }

  const initialRagEnabled = typeof ragEnabled === 'boolean'
    ? ragEnabled
    : (resolvedCategory && resolvedCategory.defaultRagEnabled === false ? false : true);

  const effectiveMode = mode || settings.importMode || 'copy';
  const papers = [...snapshot.papers];
  /** @type {Array<Record<string, any>>} */
  const imported = [];
  /** @type {Array<Record<string, any>>} */
  const duplicates = [];
  /** @type {Array<Record<string, any>>} */
  const errors = [];

  const signal = ctx?.signal;
  /** @param {Record<string, unknown>} payload */
  const emitProgress = (payload) => {
    if (typeof ctx?.onProgress !== 'function') return;
    try {
      ctx.onProgress(createProgressEvent('progress', payload));
    } catch {}
  };

  for (let i = 0; i < sourcePaths.length; i += 1) {
    if (signal?.aborted) {
      if (imported.length > 0) service.recordMutation();
      throw createOperationError('ABORTED', 'PDF import was aborted', { exitCode: 130 });
    }
    const sourcePath = sourcePaths[i];
    /** @type {string | null} */
    let storedPath = null;
    let movedFromSource = false;
    try {
      if (!isPdf(sourcePath)) throw new Error('Only PDF files can be imported');
      if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
        throw new Error(`File not found: ${sourcePath}`);
      }

      const bytes = fs.readFileSync(sourcePath);
      const contentHash = hashBytes(bytes);
      const itemMeta = metadataByPath[sourcePath] && typeof metadataByPath[sourcePath] === 'object'
        ? metadataByPath[sourcePath]
        : {};

      const duplicate = findDuplicatePaper({
        papers,
        contentHash,
        doi: itemMeta.doi,
        title: itemMeta.title,
      });

      if (duplicate) {
        duplicates.push({
          sourcePath,
          existingPaperId: duplicate.paper.id,
          title: duplicate.paper.title,
          reason: '文献已在文库中存在（内容哈希/DOI/标题匹配）',
        });
        emitProgress({
          completed: i + 1,
          total: sourcePaths.length,
          currentId: duplicate.paper.id,
          stage: 'import-pdf',
          status: 'duplicate',
          fileName: fileNameFromPath(sourcePath),
        });
        continue;
      }

      const paperId = id('paper');
      const attachmentId = id('att');
      const originalFileName = safeFileName(fileNameFromPath(sourcePath));
      let fileName = originalFileName;
      storedPath = sourcePath;
      /** @type {string | null} */
      let relativePath = null;
      if (effectiveMode !== 'keep') {
        const storedName = buildImportedAttachmentFileName({
          settings,
          paperId,
          attachmentId,
          fileName: originalFileName,
          metadata: itemMeta,
          storageDir,
        });
        storedPath = path.join(storageDir, storedName);
        fs.copyFileSync(sourcePath, storedPath);
        relativePath = path.relative(storageDir, storedPath);
        fileName = storedName;
      }
      const stat = fs.statSync(storedPath);

      const preserveOriginalPath = settings.preserveOriginalPath !== false;
      const paper = buildImportedPaperRecord({
        paperId,
        attachmentId,
        metadata: itemMeta,
        source: 'local',
        sortOrder: Math.min(0, ...papers.map((item) => item.sortOrder ?? 0)) - 1,
        categoryIds: resolvedCategoryId ? [resolvedCategoryId] : [],
        attachment: {
          ownership: effectiveMode === 'keep' ? 'external' : 'managed',
          originalPath: preserveOriginalPath ? sourcePath : null,
          originalFileName,
          storedPath,
          relativePath,
          fileName,
          fileSize: stat.size,
          contentHash,
        },
      });

      if (typeof store.saveImportedPaper === 'function') {
        store.saveImportedPaper(paper, { ragEnabled: initialRagEnabled });
      } else {
        store.savePaper(paper);
        if (!initialRagEnabled && typeof store.setPapersRagEnabled === 'function') {
          store.setPapersRagEnabled([paper.id], false);
        }
        paper.ragEnabled = initialRagEnabled;
      }
      papers.push(paper);
      let hadPartialMoveFailure = false;
      if (effectiveMode === 'move' && storedPath !== sourcePath) {
        try {
          fs.unlinkSync(sourcePath);
          movedFromSource = true;
        } catch (error) {
          hadPartialMoveFailure = true;
          errors.push({
            sourcePath,
            error: `Imported but could not remove the source file: ${error instanceof Error ? error.message : String(error)}`,
            importedPaperId: paperId,
            partial: true,
          });
        }
      }
      imported.push({
        id: paperId,
        title: paper.title,
        sourcePath,
        storedPath,
        categoryId: resolvedCategoryId,
        ragEnabled: initialRagEnabled,
        updatedAt: paper.updatedAt,
      });
      emitProgress({
        completed: i + 1,
        total: sourcePaths.length,
        currentId: paperId,
        stage: 'import-pdf',
        status: hadPartialMoveFailure ? 'partial' : 'imported',
        fileName: originalFileName,
      });
    } catch (error) {
      if (storedPath && storedPath !== sourcePath && !movedFromSource) {
        try {
          fs.rmSync(storedPath, { force: true });
        } catch {}
      }
      errors.push({
        sourcePath,
        error: error instanceof Error ? error.message : String(error),
      });
      emitProgress({
        completed: i + 1,
        total: sourcePaths.length,
        currentId: fileNameFromPath(sourcePath),
        stage: 'import-pdf',
        status: 'failed',
      });
    }
  }

  if (imported.length > 0) service.recordMutation();

  return {
    summary: {
      totalRequested: sourcePaths.length,
      importedCount: imported.length,
      duplicateCount: duplicates.length,
      failedCount: errors.filter((error) => error.partial !== true).length,
      partialFailureCount: errors.filter((error) => error.partial === true).length,
    },
    imported,
    duplicates,
    errors,
    categoryId: resolvedCategoryId,
    importMode: effectiveMode,
    ...(errors.some((error) => error.partial === true) ? { partialFailure: true } : {}),
  };
}

const SPECIAL_UPDATE_FIELDS = ['keywords', 'authors', 'tags', 'addTags', 'removeTags', 'isFavorite', 'ragEnabled'];

/**
 * 与 library_update_paper 对齐的元数据白名单更新（另支持 ragEnabled 开关与增量标签 addTags/removeTags）；未知字段显式拒绝。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function updatePaper(service, { paperId, expectedUpdatedAt, ...patch } = {}) {
  const targetId = canonicalPaperId(paperId);
  if (!targetId) throw new Error('paperId is required');
  delete patch.allowWhileAppRunning;
  const unknown = Object.keys(patch).filter(
    (key) => !UPDATABLE_PAPER_FIELDS.includes(key) && !SPECIAL_UPDATE_FIELDS.includes(key),
  );
  if (unknown.length > 0) {
    throw new Error(
      `Unsupported update fields: ${unknown.join(', ')}. `
      + `Updatable fields: ${[...UPDATABLE_PAPER_FIELDS, ...SPECIAL_UPDATE_FIELDS].join(', ')}`,
    );
  }
  if (Object.keys(patch).length === 0) throw new Error('No fields to update');
  if (patch.tags !== undefined && (patch.addTags !== undefined || patch.removeTags !== undefined)) {
    throw new Error('tags cannot be combined with addTags or removeTags');
  }

  const hasRagEnabled = Object.prototype.hasOwnProperty.call(patch, 'ragEnabled');
  if (hasRagEnabled && typeof patch.ragEnabled !== 'boolean') {
    throw new Error('ragEnabled must be a boolean');
  }
  const { ragEnabled, ...metadataPatch } = patch;
  const hasMetadataPatch = Object.keys(metadataPatch).length > 0;

  const { applyPaperMetadataPatch } = loadLibraryDomain();
  const guard = service.writeGuard;
  const store = service.getLibraryStore();
  const updated = store.applyPaperChange({
    paperId: targetId,
    expectedUpdatedAt,
    requireVersion: isVersionRequiredWrite(guard),
    ragEnabled: hasRagEnabled ? ragEnabled : undefined,
    change: hasMetadataPatch
      ? /** @param {any} paper */ (paper) => {
        applyPaperMetadataPatch(paper, metadataPatch);
      }
      : null,
  });

  if (hasRagEnabled && ragEnabled === false) {
    discardStagedRebuildsForExcludedPapers(service, [targetId], 'update_paper');
  }

  return {
    paper: {
      id: updated.id,
      title: updated.title,
      titleZh: updated.titleZh ?? null,
      year: updated.year ?? null,
      doi: updated.doi ?? null,
      tier: updated.tier ?? null,
      categoryIds: updated.categoryIds ?? [],
      tags: (updated.tags ?? []).map((/** @type {any} */ t) => t.name),
      ragEnabled: updated.ragEnabled !== false,
      updatedAt: updated.updatedAt,
    },
  };
}

/**
 * 分类管理：create / rename / move / update / delete。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function manageCategory(service, {
  action,
  categoryId = '',
  name = '',
  parentId,
  sortOrder,
  defaultRagEnabled,
  expectedUpdatedAt,
  expectedCategoryVersions,
} = {}) {
  const op = cleanString(action);
  if (!['create', 'rename', 'move', 'update', 'delete'].includes(op)) {
    throw new Error(`action must be one of: create, rename, move, update, delete (got: ${action})`);
  }
  if (defaultRagEnabled !== undefined && typeof defaultRagEnabled !== 'boolean') {
    throw new Error('defaultRagEnabled must be a boolean when provided');
  }

  const guard = service.writeGuard;
  const requireVersion = isVersionRequiredWrite(guard);
  const store = service.getLibraryStore();
  const categories = store.listCategoriesWithCounts();

  if (op === 'create') {
    const categoryName = cleanString(name);
    if (!categoryName) throw new Error('name is required for create');
    let parent = null;
    const wantedParentId = cleanString(parentId);
    if (wantedParentId) {
      parent = categories.find((/** @type {any} */ item) => item.id === wantedParentId) || null;
      if (!parent) throw new Error(`Parent category does not exist: ${wantedParentId}`);
      if (parent.isSystem) throw new Error('系统分类不能作为父级分类');
    }
    const effectiveDefaultRagEnabled = typeof defaultRagEnabled === 'boolean'
      ? defaultRagEnabled
      : parent
        ? parent.defaultRagEnabled !== false
        : true;
    const category = {
      id: id('cat'),
      name: categoryName,
      parentId: parent ? parent.id : null,
      sortOrder: categories.filter(
        (/** @type {any} */ item) => (item.parentId ?? null) === (parent ? parent.id : null) && !item.isSystem,
      ).length,
      isSystem: false,
      systemKey: null,
      defaultRagEnabled: effectiveDefaultRagEnabled,
      createdAt: now(),
      updatedAt: now(),
    };
    const saved = store.saveCategory(category);
    return { category: saved };
  }

  const target = categories.find((/** @type {any} */ item) => item.id === cleanString(categoryId));
  if (!target) throw new Error(`Category does not exist: ${categoryId}`);
  if (target.isSystem) throw new Error('系统分类不能修改或删除');

  if (op === 'rename') {
    const nextName = cleanString(name);
    if (!nextName) throw new Error('name is required for rename');
    const saved = store.saveCategory(
      {
        ...target,
        name: nextName,
        ...(typeof defaultRagEnabled === 'boolean' ? { defaultRagEnabled } : {}),
      },
      { expectedUpdatedAt, requireVersion },
    );
    return { category: saved };
  }

  if (op === 'update') {
    const nextName = cleanString(name);
    if (!nextName && typeof defaultRagEnabled !== 'boolean' && sortOrder === undefined) {
      throw new Error('update requires at least one of name, defaultRagEnabled, or sortOrder');
    }
    const saved = store.saveCategory(
      {
        ...target,
        ...(nextName ? { name: nextName } : {}),
        ...(typeof defaultRagEnabled === 'boolean' ? { defaultRagEnabled } : {}),
        ...(sortOrder != null ? { sortOrder } : {}),
      },
      { expectedUpdatedAt, requireVersion },
    );
    return { category: saved };
  }

  if (op === 'move') {
    const nextParentId = cleanString(parentId) || null;
    if (nextParentId) {
      if (nextParentId === target.id) throw new Error('分类不能移动到自身之下');
      const parent = categories.find((/** @type {any} */ item) => item.id === nextParentId);
      if (!parent) throw new Error(`Parent category does not exist: ${nextParentId}`);
      if (parent.isSystem) throw new Error('系统分类不能作为父级分类');
      const seen = new Set([target.id]);
      let cursor = parent;
      while (cursor) {
        if (seen.has(cursor.id)) throw new Error('分类不能移动到其子分类之下');
        seen.add(cursor.id);
        cursor = categories.find((/** @type {any} */ item) => item.id === cursor.parentId) || null;
      }
    }
    const saved = store.saveCategory(
      {
        ...target,
        parentId: nextParentId,
        sortOrder: sortOrder != null ? sortOrder : target.sortOrder,
      },
      { expectedUpdatedAt, requireVersion },
    );
    return { category: saved };
  }

  /** @type {Record<string, number>} */
  const versions = {};
  if (expectedCategoryVersions && typeof expectedCategoryVersions === 'object') {
    for (const [catId, ver] of Object.entries(expectedCategoryVersions)) {
      if (ver !== undefined && ver !== null) versions[cleanString(catId)] = Number(ver);
    }
  }
  if (expectedUpdatedAt !== undefined && expectedUpdatedAt !== null) {
    versions[target.id] = Number(expectedUpdatedAt);
  }

  const result = store.deleteCategories({
    categoryIds: [target.id],
    expectedVersions: Object.keys(versions).length > 0 ? versions : null,
    requireVersion,
    strictDescendantVersions: Boolean(requireVersion || Object.keys(versions).length > 0),
  });

  return {
    deletedCategoryIds: result.deletedCategoryIds,
    affectedCategoryCount: result.deletedCategoryIds.length,
    affectedPaperCount: result.affectedPaperIds.length,
    affectedPaperIds: result.affectedPaperIds,
  };
}

/**
 * @param {{ papers: Array<Record<string, any>>; settings: Record<string, any>; appPaths?: { dataDir?: string } | null; findAttachmentsByStoredPath: (storedPath: string) => Array<Record<string, any>>; deleteFiles: boolean; deleteFilePaperIds: string[] }} options
 */
function describeDeletePreview({ papers: sourcePapers, settings, appPaths = null, findAttachmentsByStoredPath, deleteFiles, deleteFilePaperIds }) {
  const { resolveManagedPdfRoots } = loadPdfNamingEngine();
  const managedRoots = resolveManagedPdfRoots(settings || {}, appPaths);
  const explicitFileIds = new Set(deleteFilePaperIds);
  /** @type {Array<Record<string, any>>} */
  const papers = [];
  /** @type {Array<Record<string, any>>} */
  const sharedFiles = [];
  /** @type {Array<Record<string, any>>} */
  const unmanagedFiles = [];
  /** @type {Map<string, Record<string, any>>} */
  const filesToDelete = new Map();

  for (const paper of sourcePapers) {
    const attachments = (paper.attachments || []).map((/** @type {any} */ attachment) => {
      const references = findAttachmentsByStoredPath(attachment.storedPath || '');
      const shared = references.some((entry) => entry.id !== attachment.id);
      const owned = attachment.ownership == null || attachment.ownership === 'managed' || attachment.ownership === true;
      const managed = Boolean(owned && attachment.storedPath && isRealManagedFilePathSync(attachment.storedPath, managedRoots));
      const selectedForRemoval = deleteFiles === true || explicitFileIds.has(paper.id);
      const willDelete = selectedForRemoval && !shared && managed;
      if (shared && attachment.storedPath) {
        sharedFiles.push({ paperId: paper.id, attachmentId: attachment.id, storedPath: attachment.storedPath });
      } else if (selectedForRemoval && attachment.storedPath && !managed) {
        unmanagedFiles.push({ paperId: paper.id, attachmentId: attachment.id, storedPath: attachment.storedPath });
      }
      if (willDelete && attachment.storedPath) {
        filesToDelete.set(attachment.storedPath, { path: attachment.storedPath, paperId: paper.id, attachmentId: attachment.id });
      }
      return {
        id: attachment.id,
        kind: attachment.kind || 'pdf',
        fileName: attachment.fileName ?? null,
        storedPath: attachment.storedPath ?? null,
        fileSize: attachment.fileSize ?? 0,
        missing: Boolean(attachment.missing),
        shared,
        managed,
        willDelete,
      };
    });
    papers.push({
      paperId: paper.id,
      title: paper.title,
      updatedAt: paper.updatedAt,
      attachments,
    });
  }

  const files = [...filesToDelete.values()];
  const previewVersion = hashBytes(Buffer.from(JSON.stringify({
    papers: papers.map((paper) => ({
      paperId: paper.paperId,
      updatedAt: paper.updatedAt,
      attachments: paper.attachments.map((/** @type {any} */ attachment) => ({
        id: attachment.id,
        kind: attachment.kind,
        fileSize: attachment.fileSize,
        missing: attachment.missing,
        storedPath: attachment.storedPath,
      })),
    })),
    deleteFiles,
    deleteFilePaperIds: [...explicitFileIds].sort(),
  })));

  return {
    previewVersion,
    papers,
    summary: {
      paperCount: papers.length,
      attachmentCount: papers.reduce((count, paper) => count + paper.attachments.length, 0),
      fileCount: files.length,
      sharedFileCount: sharedFiles.length,
      unmanagedFileCount: unmanagedFiles.length,
    },
    files,
    sharedFiles,
    unmanagedFiles,
  };
}

/**
 * 删除预览（只读）：列出目标文献的版本、附件与将删除/保留的文件。
 * @param {any} service
 * @param {{ paperIds?: string[]; deleteFiles?: boolean; deleteFilePaperIds?: string[] }} [options]
 */
function previewDeletePapers(service, { paperIds = [], deleteFiles = false, deleteFilePaperIds = [] } = {}) {
  const ids = (Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean);
  if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
  const explicitFileIds = (Array.isArray(deleteFilePaperIds) ? deleteFilePaperIds : [])
    .map(canonicalPaperId).filter(Boolean);
  const unknownFileIds = explicitFileIds.filter((paperId) => !ids.includes(paperId));
  if (unknownFileIds.length > 0) {
    throw new Error(`deleteFilePaperIds must be a subset of paperIds: ${unknownFileIds.join(', ')}`);
  }

  const db = openReadOnlyDb(service.appPaths.libraryDatabasePath);
  if (!db) {
    return {
      previewVersion: '',
      papers: [],
      summary: {
        paperCount: 0,
        attachmentCount: 0,
        fileCount: 0,
        sharedFileCount: 0,
        unmanagedFileCount: 0,
      },
      files: [],
      sharedFiles: [],
      unmanagedFiles: [],
      message: `Library database not found at: ${service.appPaths.libraryDatabasePath}`,
    };
  }
  try {
    const {
      getPaperFromDb,
      findAttachmentsByStoredPathInDb,
      loadLibrarySettingsFromDb,
    } = loadLibraryDatabaseStore();
    const settings = loadLibrarySettingsFromDb(db);
    const papers = ids.map((paperId) => {
      const paper = getPaperFromDb(db, paperId);
      if (!paper) throw new Error(`Paper does not exist: ${paperId}`);
      return paper;
    });
    return service.describeDeletePreview({
      papers,
      settings,
      appPaths: service.appPaths,
      findAttachmentsByStoredPath: (/** @type {string} */ storedPath) => findAttachmentsByStoredPathInDb(db, storedPath),
      deleteFiles: deleteFiles === true,
      deleteFilePaperIds: explicitFileIds,
    });
  } finally {
    db.close();
  }
}

/**
 * MCP 删除文献时同步清理文献 RAG 索引（保留笔记索引与原始文件）。
 * @param {any} service
 * @param {string[]} paperIds
 */
function removeRagIndexes(service, paperIds) {
  const ids = [...new Set((Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean))];
  if (ids.length === 0 || !fs.existsSync(service.appPaths.ragDatabasePath)) {
    return;
  }

  /** @type {any} */
  let ragStore = null;
  try {
    const { createRagStore } = loadRagStore();
    ragStore = createRagStore(service.appPaths, {
      skipOrphanStagingCleanup: true,
      deferVectorBackfill: true,
    });
    for (const paperId of ids) {
      ragStore.removeDocumentIndex({ documentKey: paperId });
    }
  } catch (error) {
    console.warn('[paperquay-mcp] Failed to remove RAG indexes for papers.', error);
  } finally {
    try {
      ragStore?.close();
    } catch {}
  }
}

/**
 * 删除文献记录。
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function deletePapers(service, {
  paperIds = [],
  deleteFiles = false,
  deleteFilePaperIds = [],
  previewVersion = '',
} = {}) {
  const ids = (Array.isArray(paperIds) ? paperIds : []).map(canonicalPaperId).filter(Boolean);
  if (ids.length === 0) throw new Error('paperIds must be a non-empty array');
  const explicitFileIds = (Array.isArray(deleteFilePaperIds) ? deleteFilePaperIds : [])
    .map(canonicalPaperId).filter(Boolean);
  const missingFileIds = explicitFileIds.filter((paperId) => !ids.includes(paperId));
  if (missingFileIds.length > 0) {
    throw new Error(`deleteFilePaperIds must be a subset of paperIds: ${missingFileIds.join(', ')}`);
  }

  const guard = service.writeGuard;
  const requireVersion = isVersionRequiredWrite(guard);
  const expectedPreview = cleanString(previewVersion);
  if (requireVersion && !expectedPreview) {
    /** @type {Error & { code?: string; details?: Record<string, unknown> }} */
    const error = new Error(
      'delete_papers requires previewVersion while PaperQuay is running. '
      + 'Call preview_delete_papers first, confirm with the user, then pass the previewVersion.',
    );
    error.code = 'PAPER_CONFLICT';
    error.details = { reason: 'missing-preview-version', retry: 'preview' };
    throw error;
  }

  const store = service.getLibraryStore();
  const description = store.deletePapersWithPreview({
    paperIds: ids,
    expectedPreviewVersion: expectedPreview || null,
    requirePreview: requireVersion,
    /** @param {{ papers: any[]; settings: any; findAttachmentsByStoredPath: any }} args */
    describe: ({ papers, settings, findAttachmentsByStoredPath }) => service.describeDeletePreview({
      papers,
      settings,
      appPaths: service.appPaths,
      findAttachmentsByStoredPath,
      deleteFiles: deleteFiles === true,
      deleteFilePaperIds: explicitFileIds,
    }),
  });
  service.recordMutation();
  service.removeRagIndexes(ids);

  const filesToDelete = description.files;
  /** @type {Array<{ path: string; error: string }>} */
  const fileErrors = [];
  for (const file of filesToDelete) {
    try {
      fs.rmSync(file.path, { force: true });
    } catch (error) {
      fileErrors.push({ path: file.path, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return {
    deleted: description.papers,
    total: description.papers.length,
    deletedFileCount: filesToDelete.length - fileErrors.length,
    fileErrors,
    filesToDelete: filesToDelete.map((/** @type {any} */ file) => file.path),
    ...(fileErrors.length > 0 ? { partialFailure: true } : {}),
  };
}

module.exports = {
  SET_CATEGORY_RAG_ENABLED_OPERATION,
  SET_CATEGORY_RAG_ENABLED_TOOL_DEFINITION,
  batchUpdatePapers,
  deletePapers,
  describeDeletePreview,
  importPdfs,
  manageCategory,
  previewDeletePapers,
  removeRagIndexes,
  setCategoryRagEnabled,
  setPaperCategories,
  setPapersRagEnabled,
  updatePaper,
};
