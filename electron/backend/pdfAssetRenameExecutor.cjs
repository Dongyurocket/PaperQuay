'use strict';

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { comparablePath } = require('../shared/pathUtils.cjs');
const { buildPdfAssetNamePlan, isRealManagedFilePath } = require('./pdfAssetGovernance.cjs');
const { resolveManagedPdfRoots } = require('../shared/pdfNamingEngine.cjs');
const { invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const { cleanString } = require('./utils.cjs');

const LOCK_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_LIBRARY_ID = 'native-library';

/** @param {unknown} error */
function toErrorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? 'Unknown error');
}

/** @param {unknown} error */
function getErrorCode(error) {
  return error && typeof error === 'object' ? /** @type {any} */ (error).code : undefined;
}

/** @param {unknown} error */
function isLockError(error) {
  return LOCK_ERROR_CODES.has(getErrorCode(error));
}

/**
 * @param {string} root
 * @param {string} candidate
 */
function isSubPath(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** @param {((from: string, to: string) => Promise<unknown>) | undefined} renameFn */
function resolveRenameFn(renameFn) {
  return typeof renameFn === 'function' ? renameFn : fsp.rename;
}

/** @param {string} filePath */
async function lstatIfExists(filePath) {
  try {
    return await fsp.lstat(filePath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

/** @param {Record<string, any>} library */
function buildAttachmentMap(library) {
  /** @type {Map<string, Record<string, any>>} */
  const map = new Map();
  for (const paper of Array.isArray(library?.papers) ? library.papers : []) {
    for (const attachment of Array.isArray(paper?.attachments) ? paper.attachments : []) {
      if (attachment?.id) map.set(attachment.id, attachment);
    }
  }
  return map;
}

/**
 * @param {any} store
 * @param {Iterable<string>} paperIds
 */
function collectUpdatedPapers(store, paperIds) {
  const seen = new Set();
  const papers = [];
  for (const paperId of paperIds) {
    if (!paperId || seen.has(paperId)) continue;
    seen.add(paperId);
    let paper = null;
    try {
      if (typeof store.getPaper === 'function') paper = store.getPaper(paperId);
    } catch {}
    if (!paper && typeof store.load === 'function') {
      const library = store.load();
      paper = (Array.isArray(library?.papers) ? library.papers : []).find((entry) => entry?.id === paperId) ?? null;
    }
    if (paper) papers.push(paper);
  }
  return papers;
}

/**
 * @param {string} dirPath
 * @param {string} opShort
 * @param {number} index
 * @param {string} [marker]
 */
async function buildTempPath(dirPath, opShort, index, marker = '') {
  const suffix = marker ? `-${marker}` : '';
  let candidate = path.join(dirPath, `.pq-rename-${opShort}-${index}${suffix}.tmp.pdf`);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const existing = await lstatIfExists(candidate);
      if (!existing) return candidate;
    } catch {
      // Ignore inaccessible temp path; try the next candidate.
    }
    candidate = path.join(dirPath, `.pq-rename-${opShort}-${index}${suffix}-${attempt + 1}.tmp.pdf`);
  }
  return path.join(dirPath, `.pq-rename-${opShort}-${index}${suffix}-${crypto.randomBytes(3).toString('hex')}.tmp.pdf`);
}

/** @param {{ currentPath: string; proposedPath: string }} item */
function isCaseOnlyRename(item) {
  const oldBase = path.basename(item.currentPath);
  const newBase = path.basename(item.proposedPath);
  if (oldBase === newBase) return false;
  if (comparablePath(item.currentPath) === comparablePath(item.proposedPath)) return true;
  return path.resolve(item.currentPath).toLowerCase() === path.resolve(item.proposedPath).toLowerCase();
}

/**
 * Group items whose source/target paths overlap so a lock failure can roll back
 * only the conflicting chain/cycle and leave independent items alone.
 * @param {Array<Record<string, any>>} items
 */
function assignRenameComponents(items) {
  /** @type {Map<any, any>} */
  const parent = new Map(items.map((item) => [item, item]));
  /** @param {any} item */
  const find = (item) => {
    let cursor = item;
    while (parent.get(cursor) !== cursor) {
      parent.set(cursor, parent.get(parent.get(cursor)));
      cursor = parent.get(cursor);
    }
    return cursor;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
  };

  /** @type {Map<string, Array<Record<string, any>>>} */
  const byTarget = new Map();
  for (const item of items) {
    const key = comparablePath(item.proposedPath);
    if (!byTarget.has(key)) byTarget.set(key, []);
    byTarget.get(key).push(item);
  }
  for (const item of items) {
    const sourceKey = comparablePath(item.currentPath);
    for (const target of byTarget.get(sourceKey) ?? []) {
      if (target !== item) union(item, target);
    }
  }

  const rootToId = new Map();
  let nextId = 0;
  for (const item of items) {
    const root = find(item);
    if (!rootToId.has(root)) rootToId.set(root, nextId++);
    item.componentId = rootToId.get(root);
  }
}

/**
 * @param {Array<Record<string, any>>} items
 */
function assignRollbackComponents(items) {
  /** @type {Map<any, any>} */
  const parent = new Map(items.map((item) => [item, item]));
  /** @param {any} item */
  const find = (item) => {
    let cursor = item;
    while (parent.get(cursor) !== cursor) {
      parent.set(cursor, parent.get(parent.get(cursor)));
      cursor = parent.get(cursor);
    }
    return cursor;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(leftRoot, rightRoot);
  };

  /** @type {Map<string, Array<Record<string, any>>>} */
  const byOldPath = new Map();
  for (const item of items) {
    const key = comparablePath(item.oldPath);
    if (!byOldPath.has(key)) byOldPath.set(key, []);
    byOldPath.get(key).push(item);
  }
  for (const item of items) {
    const newKey = comparablePath(item.newPath);
    for (const target of byOldPath.get(newKey) ?? []) {
      if (target !== item) union(item, target);
    }
  }

  const rootToId = new Map();
  let nextId = 0;
  for (const item of items) {
    const root = find(item);
    if (!rootToId.has(root)) rootToId.set(root, nextId++);
    item.componentId = rootToId.get(root);
  }
}

/**
 * @param {{
 *   item: Record<string, any>;
 *   store: any;
 *   settings: Record<string, any>;
 *   appPaths: any;
 *   pathPolicy: any;
 *   activeIds: Set<string>;
 * }} input
 */
async function precheckPdfRenameItem({ item, store, settings, appPaths, pathPolicy, activeIds }) {
  if (activeIds.has(item.paperId)) {
    return { state: 'skipped', reason: '该文献正在执行 RetainPDF 翻译任务，已跳过' };
  }
  let sourceStat;
  try {
    sourceStat = await fsp.lstat(item.currentPath);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { state: 'skipped', reason: '磁盘文件缺失，请先重新定位附件' };
    }
    return { state: 'skipped', reason: '无法访问源文件，已跳过改名', error: toErrorMessage(error) };
  }
  if (sourceStat.isSymbolicLink()) {
    return { state: 'skipped', reason: '外部文件不在受管目录内，不会改名' };
  }
  if (!sourceStat.isFile()) {
    return { state: 'skipped', reason: '源路径不是普通 PDF 文件，已跳过' };
  }
  const managed = await isRealManagedFilePath(item.currentPath, settings, appPaths);
  if (!managed) {
    return { state: 'skipped', reason: '外部文件不在受管目录内，不会改名' };
  }
  if (typeof store.findAttachmentsByStoredPath === 'function') {
    const matches = store.findAttachmentsByStoredPath(item.currentPath);
    if (Array.isArray(matches) && matches.some((match) => match && match.id && match.id !== item.attachmentId)) {
      return { state: 'skipped', reason: '多条附件共享同一物理文件，已跳过以避免悬空引用' };
    }
  }
  if (pathPolicy && typeof pathPolicy.isWriteAllowed === 'function') {
    if (!pathPolicy.isWriteAllowed(item.currentPath) || !pathPolicy.isWriteAllowed(item.proposedPath)) {
      return { state: 'skipped', reason: '目录未获得写入授权，请在设置中重新选择目录' };
    }
  }
  return null;
}

/**
 * Execute a validated PDF filename plan atomically, persisting an operation ledger
 * and path aliases while isolating locked files.
 *
 * @param {{
 *   store: any;
 *   appPaths?: any;
 *   pathPolicy?: any;
 *   activeRetainPdfPaperIds?: Iterable<string> | (() => Iterable<string>) | null;
 *   planHash?: string;
 *   attachmentIds?: string[] | null;
 *   scope?: Record<string, any> | null;
 *   overrideConfig?: Record<string, any> | null;
 *   renameFn?: (from: string, to: string) => Promise<unknown>;
 * }} options
 */
async function applyPdfAssetNamePlan(options) {
  const {
    store,
    appPaths = null,
    pathPolicy = null,
    activeRetainPdfPaperIds = null,
    planHash,
    attachmentIds,
    scope = null,
    overrideConfig = null,
    renameFn,
  } = options || {};
  if (!store || typeof store.load !== 'function') throw new Error('Library store is required');
  const runRename = resolveRenameFn(renameFn);
  const activeIds = new Set(
    typeof activeRetainPdfPaperIds === 'function'
      ? (activeRetainPdfPaperIds() ?? [])
      : (activeRetainPdfPaperIds ?? []),
  );

  const library = store.load();
  const settings = library?.settings && typeof library.settings === 'object' ? library.settings : {};
  const planOptions = {
    ...(scope && typeof scope === 'object' ? scope : {}),
    ...(overrideConfig ? { overrideConfig } : {}),
    appPaths,
    pathPolicy,
    activeRetainPdfPaperIds: activeIds,
  };
  const plan = buildPdfAssetNamePlan(library, planOptions);
  const expectedPlanHash = cleanString(planHash);
  if (!expectedPlanHash || expectedPlanHash !== plan.planHash) {
    throw new Error('PLAN_STALE: 文件命名预览已过期，请刷新预览后重试');
  }

  const selection = Array.isArray(attachmentIds)
    ? new Set(attachmentIds.map((id) => String(id)))
    : null;
  const selectedOperations = plan.operations.filter((operation) => (
    operation.executionStatus === 'rename'
    && (!selection || selection.has(String(operation.attachmentId)))
  ));
  if (selectedOperations.length === 0) {
    const skippedCount = plan.operations.filter((operation) => (
      operation.executionStatus !== 'rename'
      || (selection && !selection.has(String(operation.attachmentId)))
    )).length;
    return {
      operationId: '',
      status: 'noop',
      renamedCount: 0,
      skippedCount,
      failedCount: 0,
      pathMap: {},
      updatedPapers: [],
      items: [],
    };
  }

  const attachmentById = buildAttachmentMap(library);
  const { storageDir } = resolveManagedPdfRoots(settings, appPaths);
  const items = selectedOperations.map((operation) => {
    const attachment = attachmentById.get(operation.attachmentId) ?? null;
    const oldPath = path.resolve(operation.currentPath);
    const newPath = path.resolve(operation.proposedPath);
    const oldFileName = cleanString(operation.currentFileName) || path.basename(oldPath);
    const newFileName = cleanString(operation.proposedFileName) || path.basename(newPath);
    const oldRelativePath = attachment && attachment.relativePath !== undefined && attachment.relativePath !== null
      ? attachment.relativePath
      : null;
    const newRelativePath = storageDir && isSubPath(storageDir, newPath)
      ? path.relative(storageDir, newPath).replace(/\\/g, '/')
      : null;
    const result = {
      paperId: operation.paperId,
      attachmentId: operation.attachmentId,
      role: operation.role,
      oldPath,
      newPath,
      oldFileName,
      newFileName,
      oldRelativePath,
      newRelativePath,
      state: '',
      reason: '',
      error: '',
    };
    return {
      operation,
      paperId: operation.paperId,
      attachmentId: operation.attachmentId,
      role: operation.role,
      currentPath: oldPath,
      proposedPath: newPath,
      oldFileName,
      newFileName,
      oldRelativePath,
      newRelativePath,
      contentHash: operation.contentHash ?? null,
      fileSize: operation.fileSize ?? null,
      isStaged: false,
      stagedTempPath: null,
      componentId: 0,
      needsStaging: false,
      result,
    };
  });

  const setResult = (item, patch) => {
    item.result.state = patch.state;
    if (patch.reason !== undefined) item.result.reason = patch.reason;
    if (patch.error !== undefined) item.result.error = patch.error;
  };

  for (const item of items) {
    const skip = await precheckPdfRenameItem({ item, store, settings, appPaths, pathPolicy, activeIds });
    if (skip) {
      setResult(item, skip);
    }
  }

  const runnable = items.filter((item) => !item.result.state);
  if (runnable.length > 0) {
    assignRenameComponents(runnable);
  }

  const operationId = `op_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const createdAt = Date.now();
  const progress = { items: [], stagedTempPaths: {} };
  const operation = {
    operationId,
    schemaVersion: 1,
    ruleVersion: 2,
    planHash: plan.planHash,
    status: 'running',
    plan: {
      namingVersion: plan.namingVersion,
      planHash: plan.planHash,
      config: plan.config ?? null,
      scope: scope ?? null,
      overrideConfig: overrideConfig ?? null,
      selectedAttachmentIds: items.map((item) => item.attachmentId),
      items: selectedOperations.map((operationEntry) => ({ ...operationEntry })),
    },
    progress,
    createdAt,
    updatedAt: createdAt,
  };

  const persistOperation = () => {
    operation.updatedAt = Date.now();
    progress.items = items
      .filter((item) => item.result.state)
      .map((item) => ({ ...item.result }));
    operation.progress = progress;
    store.savePdfAssetOperation(operation);
  };

  store.savePdfAssetOperation(operation);

  const opShort = crypto.createHash('sha256').update(operationId).digest('hex').slice(0, 8);

  /** @type {Map<number, Array<Record<string, any>>>} */
  const itemsByComponent = new Map();
  for (const item of runnable) {
    if (!itemsByComponent.has(item.componentId)) itemsByComponent.set(item.componentId, []);
    itemsByComponent.get(item.componentId).push(item);
  }

  const proposedKeys = new Set(runnable.map((item) => comparablePath(item.proposedPath)));
  for (const item of runnable) {
    item.needsStaging = isCaseOnlyRename(item) || proposedKeys.has(comparablePath(item.currentPath));
  }

  async function restoreStagedToOldPath(item) {
    if (!item.stagedTempPath) return '';
    const tempPath = item.stagedTempPath;
    try {
      const oldExists = await lstatIfExists(item.currentPath);
      if (oldExists) {
        return `原路径仍被占用，临时文件保留：${tempPath}`;
      }
      await runRename(tempPath, item.currentPath);
      delete progress.stagedTempPaths[item.attachmentId];
      item.stagedTempPath = null;
      return '';
    } catch (error) {
      return toErrorMessage(error);
    }
  }

  async function compensateStagedComponentFailure(failedItem) {
    const componentItems = itemsByComponent.get(failedItem.componentId) ?? [failedItem];
    const landed = componentItems
      .filter((entry) => entry.result.state === 'renamed')
      .reverse();
    for (const landedItem of landed) {
      try {
        await runRename(landedItem.proposedPath, landedItem.currentPath);
        try {
          store.commitAttachmentRename({
            paperId: landedItem.paperId,
            attachmentId: landedItem.attachmentId,
            oldPath: landedItem.proposedPath,
            newPath: landedItem.currentPath,
            relativePath: landedItem.oldRelativePath,
            newFileName: landedItem.oldFileName,
            contentHash: landedItem.contentHash,
            fileSize: landedItem.fileSize,
            operationId,
            libraryId: DEFAULT_LIBRARY_ID,
          });
        } catch {}
        setResult(landedItem, {
          state: 'failed',
          reason: '同一依赖链中的文件被占用，已恢复原名',
          error: '',
        });
      } catch (error) {
        setResult(landedItem, {
          state: 'failed',
          reason: '同一依赖链中的文件被占用，回退失败',
          error: toErrorMessage(error),
        });
      }
    }

    for (const componentItem of componentItems) {
      if (componentItem === failedItem) continue;
      if (componentItem.result.state) continue;
      if (!componentItem.stagedTempPath) continue;
      const restoreError = await restoreStagedToOldPath(componentItem);
      if (restoreError) {
        setResult(componentItem, {
          state: 'failed',
          reason: '同一依赖链中的文件被占用，临时文件恢复失败',
          error: restoreError,
        });
      } else {
        setResult(componentItem, {
          state: 'failed',
          reason: '同一依赖链中的文件被占用，已恢复原名',
          error: '',
        });
      }
    }

    if (failedItem.stagedTempPath) {
      const restoreError = await restoreStagedToOldPath(failedItem);
      if (restoreError) {
        failedItem.result.error = failedItem.result.error
          ? `${failedItem.result.error}；${restoreError}`
          : restoreError;
      }
    }

    for (const componentItem of componentItems) {
      if (!componentItem.result.state) {
        setResult(componentItem, {
          state: 'failed',
          reason: '同一依赖链中的文件被占用，已跳过',
          error: '',
        });
      }
    }
  }

  // Stage A: move case-only renames and chain/cycle sources to temporary names first.
  const failedComponents = new Set();
  const stagedItems = [];
  let stagedIndex = 0;
  for (const item of runnable) {
    if (!item.needsStaging) continue;
    if (failedComponents.has(item.componentId)) {
      setResult(item, { state: 'failed', reason: '同一依赖链中的文件被占用，已跳过', error: '' });
      continue;
    }
    const tempPath = await buildTempPath(path.dirname(item.currentPath), opShort, stagedIndex);
    stagedIndex += 1;
    try {
      await runRename(item.currentPath, tempPath);
    } catch (error) {
      const locked = isLockError(error);
      setResult(item, {
        state: locked ? 'failed-locked' : 'failed',
        reason: locked ? '文件正被其他程序占用，已跳过改名' : '临时中转改名失败',
        error: toErrorMessage(error),
      });
      failedComponents.add(item.componentId);
      for (const staged of stagedItems) {
        if (staged.componentId !== item.componentId || !staged.stagedTempPath) continue;
        const restoreError = await restoreStagedToOldPath(staged);
        if (restoreError) {
          setResult(staged, {
            state: 'failed',
            reason: '同一依赖链中的文件被占用，临时文件恢复失败',
            error: restoreError,
          });
        } else {
          setResult(staged, {
            state: 'failed',
            reason: '同一依赖链中的文件被占用，已恢复原名',
            error: '',
          });
        }
      }
      persistOperation();
      continue;
    }
    item.stagedTempPath = tempPath;
    item.isStaged = true;
    progress.stagedTempPaths[item.attachmentId] = tempPath;
    stagedItems.push(item);
    persistOperation();
  }

  for (const item of runnable) {
    if (item.result.state) continue;
    if (failedComponents.has(item.componentId)) {
      setResult(item, { state: 'failed', reason: '同一依赖链中的文件被占用，已跳过', error: '' });
    }
  }
  persistOperation();

  // Stage B: land each runnable item, verify destination absence, commit SQLite per item.
  for (const item of runnable) {
    if (item.result.state) continue;
    const effectiveSrc = item.stagedTempPath || item.currentPath;
    let destinationExists = false;
    try {
      const destination = await lstatIfExists(item.proposedPath);
      destinationExists = Boolean(destination);
    } catch (error) {
      setResult(item, {
        state: 'failed',
        reason: '无法检查目标路径，已跳过改名',
        error: toErrorMessage(error),
      });
      if (item.stagedTempPath) await compensateStagedComponentFailure(item);
      persistOperation();
      continue;
    }
    if (destinationExists) {
      setResult(item, {
        state: 'failed',
        reason: '目标文件已存在，未覆盖',
        error: '',
      });
      if (item.stagedTempPath) await compensateStagedComponentFailure(item);
      persistOperation();
      continue;
    }

    try {
      await runRename(effectiveSrc, item.proposedPath);
    } catch (error) {
      const locked = isLockError(error);
      setResult(item, {
        state: locked ? 'failed-locked' : 'failed',
        reason: locked ? '文件正被其他程序占用，已跳过改名' : '文件改名失败',
        error: toErrorMessage(error),
      });
      if (item.stagedTempPath) await compensateStagedComponentFailure(item);
      persistOperation();
      continue;
    }

    try {
      store.commitAttachmentRename({
        paperId: item.paperId,
        attachmentId: item.attachmentId,
        oldPath: item.currentPath,
        newPath: item.proposedPath,
        relativePath: item.newRelativePath,
        newFileName: item.newFileName,
        contentHash: item.contentHash,
        fileSize: item.fileSize,
        operationId,
        libraryId: DEFAULT_LIBRARY_ID,
      });
      setResult(item, { state: 'renamed', reason: '', error: '' });
      if (item.stagedTempPath) {
        delete progress.stagedTempPaths[item.attachmentId];
        item.stagedTempPath = null;
      }
      persistOperation();
    } catch (error) {
      const originalStagedTemp = item.stagedTempPath;
      let compensationError = '';
      if (originalStagedTemp) {
        try {
          await runRename(item.proposedPath, originalStagedTemp);
        } catch (moveBackError) {
          compensationError = toErrorMessage(moveBackError);
        }
      } else {
        try {
          await runRename(item.proposedPath, item.currentPath);
        } catch (moveBackError) {
          compensationError = toErrorMessage(moveBackError);
        }
      }
      setResult(item, {
        state: 'failed',
        reason: '写入数据库失败，已撤销磁盘改名',
        error: compensationError
          ? `${toErrorMessage(error)}；补偿失败：${compensationError}`
          : toErrorMessage(error),
      });
      if (originalStagedTemp && !compensationError) {
        await compensateStagedComponentFailure(item);
      }
      persistOperation();
    }
  }

  const results = items.map((item) => ({ ...item.result }));
  const renamedItems = items.filter((item) => item.result.state === 'renamed');
  const renamedCount = renamedItems.length;
  const skippedCount = results.filter((result) => result.state === 'skipped' || result.state === 'unchanged').length;
  const failedCount = results.length - renamedCount - skippedCount;
  let status = 'failed';
  if (renamedCount > 0) {
    status = failedCount === 0 && skippedCount === 0 ? 'completed' : 'partial';
  }

  progress.items = results;
  operation.progress = progress;
  operation.status = status;
  operation.updatedAt = Date.now();
  store.savePdfAssetOperation(operation);

  /** @type {Record<string, string>} */
  const pathMap = {};
  for (const item of renamedItems) {
    pathMap[item.currentPath] = item.proposedPath;
  }
  const affectedPaths = new Set();
  for (const item of items) {
    affectedPaths.add(item.currentPath);
    affectedPaths.add(item.proposedPath);
    const pendingTemp = progress.stagedTempPaths[item.attachmentId];
    if (pendingTemp) affectedPaths.add(pendingTemp);
  }
  invalidateAttachmentAvailability([...affectedPaths].filter(Boolean));

  const updatedPapers = collectUpdatedPapers(
    store,
    [...new Set(renamedItems.map((item) => item.paperId))],
  );

  return {
    operationId,
    status,
    renamedCount,
    skippedCount,
    failedCount,
    pathMap,
    updatedPapers,
    items: results,
  };
}

/**
 * Normalize a stored progress entry into a rollback execution entry.
 * @param {Record<string, any>} progressItem
 * @param {Record<string, any> | null} planItem
 */
function normalizeRollbackEntry(progressItem, planItem) {
  const attachmentId = cleanString(progressItem?.attachmentId) || cleanString(planItem?.attachmentId);
  const paperId = cleanString(progressItem?.paperId) || cleanString(planItem?.paperId);
  const oldRaw = cleanString(progressItem?.oldPath)
    || cleanString(progressItem?.currentPath)
    || cleanString(planItem?.currentPath)
    || cleanString(planItem?.oldPath);
  const newRaw = cleanString(progressItem?.newPath)
    || cleanString(progressItem?.proposedPath)
    || cleanString(planItem?.proposedPath)
    || cleanString(planItem?.newPath);
  const oldPath = oldRaw ? path.resolve(oldRaw) : '';
  const newPath = newRaw ? path.resolve(newRaw) : '';
  const oldFileName = cleanString(progressItem?.oldFileName)
    || cleanString(planItem?.currentFileName)
    || (oldPath ? path.basename(oldPath) : '');
  const newFileName = cleanString(progressItem?.newFileName)
    || cleanString(planItem?.proposedFileName)
    || (newPath ? path.basename(newPath) : '');
  const result = {
    paperId,
    attachmentId,
    role: progressItem?.role || planItem?.role || 'original',
    oldPath,
    newPath,
    oldFileName,
    newFileName,
    oldRelativePath: progressItem?.oldRelativePath === undefined ? null : progressItem.oldRelativePath,
    newRelativePath: progressItem?.newRelativePath === undefined ? null : progressItem.newRelativePath,
    state: '',
    reason: '',
    error: '',
  };
  return {
    paperId,
    attachmentId,
    role: result.role,
    oldPath,
    newPath,
    oldFileName,
    newFileName,
    oldRelativePath: result.oldRelativePath,
    newRelativePath: result.newRelativePath,
    componentId: 0,
    stagedTempPath: null,
    result,
  };
}

/**
 * Roll back a previously applied PDF rename operation (including crash recovery
 * of lingering temp files from an interrupted running operation).
 *
 * @param {{
 *   store: any;
 *   appPaths?: any;
 *   pathPolicy?: any;
 *   operationId?: string;
 *   renameFn?: (from: string, to: string) => Promise<unknown>;
 * }} options
 */
async function rollbackPdfAssetOperation(options) {
  const {
    store,
    appPaths = null,
    pathPolicy = null,
    operationId,
    renameFn,
  } = options || {};
  if (!store || typeof store !== 'object') throw new Error('Library store is required');
  const cleanOperationId = cleanString(operationId);
  if (!cleanOperationId) throw new Error('缺少需要回滚的改名操作 ID');
  const operation = typeof store.getPdfAssetOperation === 'function'
    ? store.getPdfAssetOperation(cleanOperationId)
    : null;
  if (!operation) throw new Error(`未找到 PDF 改名操作：${cleanOperationId}`);
  if (operation.status === 'rolled-back') {
    throw new Error(`PDF 改名操作已回滚：${cleanOperationId}`);
  }

  const runRename = resolveRenameFn(renameFn);
  const progress = operation.progress && typeof operation.progress === 'object' ? operation.progress : {};
  const progressItems = Array.isArray(progress.items) ? progress.items : [];
  const planItems = Array.isArray(operation.plan?.items) ? operation.plan.items : [];
  /** @type {Map<string, Record<string, any>>} */
  const planByAttachment = new Map();
  for (const entry of planItems) {
    const key = cleanString(entry?.attachmentId);
    if (key) planByAttachment.set(key, entry);
  }
  /** @type {Map<string, Record<string, any>>} */
  const progressByAttachment = new Map();
  for (const entry of progressItems) {
    const key = cleanString(entry?.attachmentId);
    if (key) progressByAttachment.set(key, entry);
  }
  const stagedTempPaths = progress.stagedTempPaths && typeof progress.stagedTempPaths === 'object'
    && !Array.isArray(progress.stagedTempPaths)
    ? { ...progress.stagedTempPaths }
    : {};

  let relativeSettings = {};
  try {
    if (typeof store.loadSettings === 'function') {
      relativeSettings = store.loadSettings() ?? {};
    } else if (typeof store.load === 'function') {
      relativeSettings = store.load()?.settings ?? {};
    }
  } catch {
    relativeSettings = {};
  }
  const { storageDir: fallbackStorageDir } = resolveManagedPdfRoots(relativeSettings, appPaths);
  const resolveRelativeFallback = (targetPath) => {
    if (!targetPath || !fallbackStorageDir) return null;
    if (!isSubPath(fallbackStorageDir, targetPath)) return null;
    return path.relative(fallbackStorageDir, targetPath).replace(/\\/g, '/');
  };
  const findAttachmentByOldPath = (oldPathValue) => {
    const targetKey = comparablePath(oldPathValue);
    for (const [attachmentId, item] of progressByAttachment.entries()) {
      const candidate = cleanString(item?.oldPath)
        || cleanString(item?.currentPath)
        || cleanString(item?.newPath)
        || cleanString(item?.proposedPath);
      if (candidate && comparablePath(candidate) === targetKey) return attachmentId;
    }
    for (const [attachmentId, item] of planByAttachment.entries()) {
      const candidate = cleanString(item?.currentPath) || cleanString(item?.oldPath);
      if (candidate && comparablePath(candidate) === targetKey) return attachmentId;
    }
    return '';
  };

  /** @type {Array<{ storageKey: string | null; attachmentId: string; tempPath: string; oldPath: string }>} */
  const lingeringEntries = [];
  const stagedRaw = progress.stagedTempPaths;
  if (Array.isArray(stagedRaw)) {
    for (const raw of stagedRaw) {
      if (raw && typeof raw === 'object') {
        const tempPath = cleanString(raw.tempPath) || cleanString(raw.path);
        const oldCandidate = cleanString(raw.oldPath) || cleanString(raw.originalPath);
        const attachmentId = cleanString(raw.attachmentId)
          || (oldCandidate ? findAttachmentByOldPath(oldCandidate) : '');
        if (tempPath) {
          lingeringEntries.push({
            storageKey: null,
            attachmentId,
            tempPath,
            oldPath: oldCandidate ? path.resolve(oldCandidate) : '',
          });
        }
      }
    }
  } else if (stagedRaw && typeof stagedRaw === 'object') {
    for (const [keyRaw, valueRaw] of Object.entries(stagedRaw)) {
      const key = cleanString(keyRaw);
      if (!key) continue;
      if (valueRaw && typeof valueRaw === 'object' && !Array.isArray(valueRaw)) {
        const tempPath = cleanString(valueRaw.tempPath) || cleanString(valueRaw.path);
        const oldCandidate = cleanString(valueRaw.oldPath) || cleanString(valueRaw.originalPath);
        const attachmentId = cleanString(valueRaw.attachmentId)
          || (oldCandidate ? findAttachmentByOldPath(oldCandidate) : key);
        if (tempPath) {
          lingeringEntries.push({
            storageKey: keyRaw,
            attachmentId,
            tempPath,
            oldPath: oldCandidate ? path.resolve(oldCandidate) : '',
          });
        }
        continue;
      }
      const value = cleanString(valueRaw);
      if (!value) continue;
      const keyIsTemp = path.basename(key).startsWith('.pq-rename-');
      const valueIsTemp = path.basename(value).startsWith('.pq-rename-');
      if (keyIsTemp && !valueIsTemp) {
        const oldPath = path.resolve(value);
        lingeringEntries.push({
          storageKey: keyRaw,
          attachmentId: findAttachmentByOldPath(oldPath),
          tempPath: key,
          oldPath,
        });
      } else {
        let attachmentId = key;
        let oldPath = '';
        const progressItem = progressByAttachment.get(key) ?? null;
        const planItem = planByAttachment.get(key) ?? null;
        if (progressItem || planItem) {
          const oldRaw = cleanString(progressItem?.oldPath)
            || cleanString(progressItem?.currentPath)
            || cleanString(planItem?.currentPath)
            || cleanString(planItem?.oldPath);
          if (oldRaw) oldPath = path.resolve(oldRaw);
        } else if (!valueIsTemp || key.includes('/') || key.includes('\\') || path.isAbsolute(key)) {
          oldPath = path.resolve(key);
          attachmentId = findAttachmentByOldPath(oldPath);
        }
        lingeringEntries.push({
          storageKey: keyRaw,
          attachmentId,
          tempPath: value,
          oldPath,
        });
      }
    }
  }

  /** @type {Array<Record<string, any>>} */
  const lingeringTempResults = [];
  for (const lingering of lingeringEntries) {
    const attachmentId = lingering.attachmentId;
    const tempPath = lingering.tempPath;
    const progressItem = progressByAttachment.get(attachmentId) ?? null;
    const planItem = planByAttachment.get(attachmentId) ?? null;
    const oldRaw = lingering.oldPath
      || cleanString(progressItem?.oldPath)
      || cleanString(progressItem?.currentPath)
      || cleanString(planItem?.currentPath)
      || cleanString(planItem?.oldPath);
    if (!oldRaw) continue;
    const oldPath = path.resolve(oldRaw);
    const newRaw = cleanString(progressItem?.newPath)
      || cleanString(progressItem?.proposedPath)
      || cleanString(planItem?.proposedPath)
      || cleanString(planItem?.newPath);
    const newPath = newRaw ? path.resolve(newRaw) : '';
    const baseResult = {
      paperId: cleanString(progressItem?.paperId) || cleanString(planItem?.paperId),
      attachmentId,
      role: progressItem?.role || planItem?.role || 'original',
      oldPath,
      newPath,
      oldFileName: cleanString(progressItem?.oldFileName)
        || cleanString(planItem?.currentFileName)
        || path.basename(oldPath),
      newFileName: cleanString(progressItem?.newFileName)
        || cleanString(planItem?.proposedFileName)
        || (newPath ? path.basename(newPath) : path.basename(oldPath)),
      oldRelativePath: progressItem?.oldRelativePath === undefined
        ? resolveRelativeFallback(oldPath)
        : progressItem.oldRelativePath,
      newRelativePath: progressItem?.newRelativePath === undefined ? null : progressItem.newRelativePath,
      state: 'failed',
      reason: '',
      error: '',
    };

    let tempStat = null;
    try {
      tempStat = await lstatIfExists(tempPath);
    } catch (error) {
      lingeringTempResults.push({
        ...baseResult,
        state: 'failed',
        reason: '无法检查临时文件状态',
        error: toErrorMessage(error),
      });
      continue;
    }
    if (!tempStat) {
      if (lingering.storageKey !== null) delete stagedTempPaths[lingering.storageKey];
      continue;
    }
    if (!tempStat.isFile()) {
      lingeringTempResults.push({
        ...baseResult,
        state: 'rollback-conflict',
        reason: '临时路径不是普通文件，未覆盖',
      });
      continue;
    }
    const oldExists = await lstatIfExists(oldPath).catch(() => null);
    if (oldExists) {
      lingeringTempResults.push({
        ...baseResult,
        state: 'rollback-conflict',
        reason: '原路径已被占用，未覆盖临时文件',
      });
      continue;
    }
    try {
      await runRename(tempPath, oldPath);
      if (lingering.storageKey !== null) delete stagedTempPaths[lingering.storageKey];
      lingeringTempResults.push({
        ...baseResult,
        state: 'rolled-back',
        reason: '已从临时文件恢复原名',
      });
    } catch (error) {
      const locked = isLockError(error);
      lingeringTempResults.push({
        ...baseResult,
        state: locked ? 'failed-locked' : 'failed',
        reason: locked ? '临时文件正被其他程序占用，恢复失败' : '临时文件恢复失败',
        error: toErrorMessage(error),
      });
    }
  }

  /** @type {Array<Record<string, any>>} */
  const committedEntries = [];
  for (const progressItem of progressItems) {
    if (!progressItem || progressItem.state !== 'renamed') continue;
    const attachmentId = cleanString(progressItem.attachmentId);
    if (!attachmentId) continue;
    const planItem = planByAttachment.get(attachmentId) ?? null;
    const entry = normalizeRollbackEntry(progressItem, planItem);
    if (!entry.oldPath || !entry.newPath) continue;
    if (progressItem.oldRelativePath === undefined) {
      const fallbackRelative = resolveRelativeFallback(entry.oldPath);
      entry.oldRelativePath = fallbackRelative;
      entry.result.oldRelativePath = fallbackRelative;
    }
    committedEntries.push(entry);
  }

  const setEntryResult = (entry, patch) => {
    entry.result.state = patch.state;
    if (patch.reason !== undefined) entry.result.reason = patch.reason;
    if (patch.error !== undefined) entry.result.error = patch.error;
  };

  for (const entry of committedEntries) {
    let newStat = null;
    try {
      newStat = await lstatIfExists(entry.newPath);
    } catch (error) {
      setEntryResult(entry, {
        state: 'failed',
        reason: '无法检查当前文件状态',
        error: toErrorMessage(error),
      });
      continue;
    }
    if (!newStat || !newStat.isFile()) {
      setEntryResult(entry, {
        state: 'rollback-conflict',
        reason: '改名后的文件已不存在，无法回滚',
        error: '',
      });
      continue;
    }
    if (pathPolicy && typeof pathPolicy.isWriteAllowed === 'function') {
      if (!pathPolicy.isWriteAllowed(entry.newPath) || !pathPolicy.isWriteAllowed(entry.oldPath)) {
        setEntryResult(entry, {
          state: 'failed',
          reason: '目录未获得写入授权，无法回滚',
          error: '',
        });
        continue;
      }
    }
  }

  const survivingEntries = committedEntries.filter((entry) => !entry.result.state);
  const newPathKeys = new Set(survivingEntries.map((entry) => comparablePath(entry.newPath)));
  for (const entry of survivingEntries) {
    let oldStat = null;
    try {
      oldStat = await lstatIfExists(entry.oldPath);
    } catch (error) {
      setEntryResult(entry, {
        state: 'failed',
        reason: '无法检查原路径状态',
        error: toErrorMessage(error),
      });
      continue;
    }
    if (!oldStat) continue;
    const sameCaseVariant = comparablePath(entry.oldPath) === comparablePath(entry.newPath);
    if (sameCaseVariant) continue;
    const occupiedByReversalItem = newPathKeys.has(comparablePath(entry.oldPath));
    if (!occupiedByReversalItem) {
      setEntryResult(entry, {
        state: 'rollback-conflict',
        reason: '原路径已被其他文件占用，未覆盖',
        error: '',
      });
    }
  }

  const runnableEntries = committedEntries.filter((entry) => !entry.result.state);
  if (runnableEntries.length > 0) {
    assignRollbackComponents(runnableEntries);
  }
  const oldPathKeys = new Set(runnableEntries.map((entry) => comparablePath(entry.oldPath)));
  for (const entry of runnableEntries) {
    const isCaseVariant = path.basename(entry.oldPath) !== path.basename(entry.newPath)
      && comparablePath(entry.oldPath) === comparablePath(entry.newPath);
    const caseInsensitiveVariant = path.basename(entry.oldPath) !== path.basename(entry.newPath)
      && path.resolve(entry.oldPath).toLowerCase() === path.resolve(entry.newPath).toLowerCase();
    entry.needsStaging = isCaseVariant
      || caseInsensitiveVariant
      || oldPathKeys.has(comparablePath(entry.newPath));
  }

  const opShort = crypto.createHash('sha256').update(cleanOperationId).digest('hex').slice(0, 8);
  const failedComponents = new Set();
  const stagedEntries = [];
  let stagedIndex = 0;
  for (const entry of runnableEntries) {
    if (!entry.needsStaging) continue;
    if (failedComponents.has(entry.componentId)) {
      setEntryResult(entry, { state: 'failed', reason: '同一依赖链中的文件被占用，已跳过', error: '' });
      continue;
    }
    const tempPath = await buildTempPath(path.dirname(entry.newPath), opShort, stagedIndex, 'rb');
    stagedIndex += 1;
    try {
      await runRename(entry.newPath, tempPath);
    } catch (error) {
      const locked = isLockError(error);
      setEntryResult(entry, {
        state: locked ? 'failed-locked' : 'failed',
        reason: locked ? '文件正被其他程序占用，回滚已跳过' : '回滚临时中转改名失败',
        error: toErrorMessage(error),
      });
      failedComponents.add(entry.componentId);
      for (const staged of stagedEntries) {
        if (staged.componentId !== entry.componentId || !staged.stagedTempPath) continue;
        try {
          await runRename(staged.stagedTempPath, staged.newPath);
          staged.stagedTempPath = null;
          setEntryResult(staged, {
            state: 'failed',
            reason: '同一依赖链中的文件被占用，已恢复原名',
            error: '',
          });
        } catch (restoreError) {
          setEntryResult(staged, {
            state: 'failed',
            reason: '同一依赖链中的文件被占用，临时文件恢复失败',
            error: toErrorMessage(restoreError),
          });
        }
      }
      continue;
    }
    entry.stagedTempPath = tempPath;
    stagedEntries.push(entry);
  }

  for (const entry of runnableEntries) {
    if (entry.result.state) continue;
    if (failedComponents.has(entry.componentId)) {
      setEntryResult(entry, { state: 'failed', reason: '同一依赖链中的文件被占用，已跳过', error: '' });
    }
  }

  const committedPaperIds = new Set();
  for (const entry of runnableEntries) {
    if (entry.result.state) continue;
    const effectiveSrc = entry.stagedTempPath || entry.newPath;
    let destinationExists = false;
    try {
      destinationExists = Boolean(await lstatIfExists(entry.oldPath));
    } catch (error) {
      setEntryResult(entry, {
        state: 'failed',
        reason: '无法检查原路径状态',
        error: toErrorMessage(error),
      });
      if (entry.stagedTempPath) {
        await runRename(entry.stagedTempPath, entry.newPath).catch(() => {});
        entry.stagedTempPath = null;
      }
      continue;
    }
    if (destinationExists) {
      setEntryResult(entry, {
        state: 'rollback-conflict',
        reason: '原路径已被其他文件占用，未覆盖',
        error: '',
      });
      if (entry.stagedTempPath) {
        try {
          await runRename(entry.stagedTempPath, entry.newPath);
          entry.stagedTempPath = null;
        } catch (restoreError) {
          entry.result.error = toErrorMessage(restoreError);
        }
      }
      continue;
    }

    try {
      await runRename(effectiveSrc, entry.oldPath);
    } catch (error) {
      const locked = isLockError(error);
      setEntryResult(entry, {
        state: locked ? 'failed-locked' : 'failed',
        reason: locked ? '文件正被其他程序占用，回滚已跳过' : '回滚文件改名失败',
        error: toErrorMessage(error),
      });
      if (entry.stagedTempPath) {
        try {
          await runRename(entry.stagedTempPath, entry.newPath);
          entry.stagedTempPath = null;
        } catch (restoreError) {
          entry.result.error = entry.result.error
            ? `${entry.result.error}；${toErrorMessage(restoreError)}`
            : toErrorMessage(restoreError);
        }
      }
      continue;
    }

    try {
      store.commitAttachmentRename({
        paperId: entry.paperId,
        attachmentId: entry.attachmentId,
        oldPath: entry.newPath,
        newPath: entry.oldPath,
        relativePath: entry.oldRelativePath,
        newFileName: entry.oldFileName,
        operationId: cleanOperationId,
        libraryId: DEFAULT_LIBRARY_ID,
      });
      entry.stagedTempPath = null;
      setEntryResult(entry, { state: 'rolled-back', reason: '', error: '' });
      committedPaperIds.add(entry.paperId);
    } catch (error) {
      let compensationError = '';
      try {
        if (entry.stagedTempPath) {
          await runRename(entry.oldPath, entry.stagedTempPath);
          await runRename(entry.stagedTempPath, entry.newPath);
        } else {
          await runRename(entry.oldPath, entry.newPath);
        }
      } catch (moveBackError) {
        compensationError = toErrorMessage(moveBackError);
      }
      entry.stagedTempPath = null;
      setEntryResult(entry, {
        state: 'failed',
        reason: '恢复数据库记录失败，已撤销磁盘回滚',
        error: compensationError
          ? `${toErrorMessage(error)}；补偿失败：${compensationError}`
          : toErrorMessage(error),
      });
    }
  }

  const committedResults = committedEntries.map((entry) => ({ ...entry.result }));
  const allResults = [...lingeringTempResults, ...committedResults];
  const rolledBackCount = allResults.filter((result) => result.state === 'rolled-back').length;
  const conflictCount = allResults.filter((result) => result.state === 'rollback-conflict').length;
  const failedCount = allResults.filter((result) => (
    result.state === 'failed' || result.state === 'failed-locked'
  )).length;
  const status = conflictCount > 0 || failedCount > 0 ? 'partial' : 'rolled-back';

  /** @type {Record<string, string>} */
  const pathMap = {};
  for (const entry of committedEntries) {
    if (entry.result.state === 'rolled-back') {
      pathMap[entry.newPath] = entry.oldPath;
      committedPaperIds.add(entry.paperId);
    }
  }
  for (const result of lingeringTempResults) {
    if (result.state === 'rolled-back' && result.paperId) {
      committedPaperIds.add(result.paperId);
    }
  }

  const nextProgressItems = progressItems.map((entry) => ({ ...entry }));
  for (const result of allResults) {
    const index = nextProgressItems.findIndex((entry) => entry?.attachmentId === result.attachmentId);
    if (index >= 0) {
      nextProgressItems[index] = { ...nextProgressItems[index], ...result };
    } else {
      nextProgressItems.push({ ...result });
    }
  }
  operation.progress = {
    ...progress,
    items: nextProgressItems,
    stagedTempPaths,
  };
  operation.status = status;
  operation.updatedAt = Date.now();
  store.savePdfAssetOperation(operation);

  const affectedPaths = new Set();
  for (const result of allResults) {
    if (result.oldPath) affectedPaths.add(result.oldPath);
    if (result.newPath) affectedPaths.add(result.newPath);
  }
  for (const tempPath of Object.values(stagedTempPaths)) {
    if (typeof tempPath === 'string' && tempPath) affectedPaths.add(tempPath);
  }
  invalidateAttachmentAvailability([...affectedPaths]);

  return {
    operationId: cleanOperationId,
    status,
    rolledBackCount,
    conflictCount,
    failedCount,
    pathMap,
    updatedPapers: collectUpdatedPapers(store, committedPaperIds),
    items: allResults,
  };
}

/**
 * @param {any} store
 * @param {{ limit?: number; activeOnly?: boolean }} [options]
 */
function listPdfAssetOperationSummaries(store, options = {}) {
  if (!store || typeof store.listPdfAssetOperations !== 'function') return [];
  const operations = store.listPdfAssetOperations({ activeOnly: Boolean(options.activeOnly) }) ?? [];
  const max = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, 500)
    : 50;
  return operations.slice(0, max).map((operation) => {
    const progress = operation?.progress && typeof operation.progress === 'object' ? operation.progress : {};
    const planItems = Array.isArray(operation?.plan?.items) ? operation.plan.items : [];
    const selectedIds = Array.isArray(operation?.plan?.selectedAttachmentIds)
      ? operation.plan.selectedAttachmentIds
      : [];
    const progressItems = Array.isArray(progress.items) ? progress.items : [];
    const stagedTempPaths = progress.stagedTempPaths && typeof progress.stagedTempPaths === 'object'
      && !Array.isArray(progress.stagedTempPaths)
      ? progress.stagedTempPaths
      : {};
    return {
      operationId: operation.operationId,
      status: operation.status,
      createdAt: Number(operation.createdAt) || 0,
      updatedAt: Number(operation.updatedAt) || 0,
      plannedCount: planItems.length || selectedIds.length || progressItems.length,
      renamedCount: progressItems.filter((item) => item?.state === 'renamed').length,
      failedCount: progressItems.filter((item) => (
        item?.state === 'failed' || item?.state === 'failed-locked'
      )).length,
      hasPendingTempFiles: Object.values(stagedTempPaths).some((value) => Boolean(cleanString(value))),
    };
  });
}

module.exports = {
  applyPdfAssetNamePlan,
  listPdfAssetOperationSummaries,
  rollbackPdfAssetOperation,
};
