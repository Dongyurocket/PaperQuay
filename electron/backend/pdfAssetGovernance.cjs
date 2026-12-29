const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  buildNormalizedPdfFileName,
  readDirectoryOccupiedNamesSync,
  resolveManagedPdfRoots,
  resolvePdfNamingConfig,
  validatePdfNamingConfig,
} = require('../shared/pdfNamingEngine.cjs');
const {
  comparablePath,
  isWithinRoot,
  safeRealpathSync,
  samePath,
} = require('../shared/pathUtils.cjs');

/**
 * Legacy-compatible single-filename builder.
 * - When `pdfNamingConfig` is provided, uses the unified naming & regex engine.
 * - When called without `pdfNamingConfig` (legacy callers/tests), preserves the
 *   classic `__<role>__<shortId8>.pdf` convention with `maxLength = 100`.
 *
 * @param {Record<string, any>} options
 * @returns {string}
 */
function buildPdfAssetFileName(options = {}) {
  return buildNormalizedPdfFileName(options).fileName;
}

/** @param {string} filePath */
async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Check whether `filePath` lexically resides under one of the managed PDF roots.
 * @param {string} filePath
 * @param {Record<string, any>} [settings]
 * @param {{ dataDir?: string } | null} [appPaths]
 */
function isManagedPath(filePath, settings = {}, appPaths = null) {
  const raw = String(filePath ?? '').trim();
  if (!raw) return false;
  const resolved = path.resolve(raw);
  const { roots } = resolveManagedPdfRoots(settings, appPaths);
  return roots.some((root) => {
    const relative = path.relative(root, resolved);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

/**
 * Symlink/junction-safe managed ownership check via `fsp.realpath`.
 * @param {string} filePath
 * @param {Record<string, any>} [settings]
 * @param {{ dataDir?: string } | null} [appPaths]
 */
async function isRealManagedFilePath(filePath, settings = {}, appPaths = null) {
  try {
    const realFile = await fsp.realpath(filePath);
    const { roots } = resolveManagedPdfRoots(settings, appPaths);
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = await fsp.realpath(root);
      } catch {
        continue;
      }
      if (isWithinRoot(realFile, realRoot) && !samePath(realFile, realRoot)) {
        return true;
      }
    }
  } catch {}
  return false;
}

/**
 * Synchronous realpath check used during planning for managed directories.
 * @param {string} filePath
 * @param {Record<string, any>} [settings]
 * @param {{ dataDir?: string } | null} [appPaths]
 */
function isRealManagedFilePathSync(filePath, settings = {}, appPaths = null) {
  try {
    const realFile = safeRealpathSync(filePath);
    const { roots } = resolveManagedPdfRoots(settings, appPaths);
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = safeRealpathSync(root);
      } catch {
        continue;
      }
      if (isWithinRoot(realFile, realRoot) && !samePath(realFile, realRoot)) {
        return true;
      }
    }
  } catch {
    return isManagedPath(filePath, settings, appPaths);
  }
  return false;
}

/**
 * @param {Record<string, any>} library
 * @param {{ appPaths?: { dataDir?: string } | null }} [options]
 */
async function inspectPdfAssets(library, options = {}) {
  const appPaths = options.appPaths ?? null;
  const entries = [];
  for (const paper of library.papers ?? []) {
    for (const attachment of paper.attachments ?? []) {
      const entry = {
        paperId: paper.id,
        paperTitle: paper.title,
        attachmentId: attachment.id,
        role: attachment.kind === 'translated-pdf' ? 'translated' : attachment.kind,
        path: attachment.storedPath,
        ownership: attachment.ownership !== 'external' && attachment.ownership !== false
          && await isRealManagedFilePath(attachment.storedPath, library.settings, appPaths),
        expectedHash: attachment.contentHash ?? null,
        status: 'unknown',
        byteLength: null,
        sha256: null,
      };
      try {
        const stat = await fsp.stat(attachment.storedPath);
        if (!stat.isFile()) throw new Error('Not a regular file');
        entry.byteLength = stat.size;
        entry.sha256 = await hashFile(attachment.storedPath);
        entry.status = entry.expectedHash && entry.expectedHash !== entry.sha256 ? 'hash-mismatch' : 'verified';
      } catch (error) {
        entry.status = error?.code === 'ENOENT' ? 'missing' : 'unreadable';
      }
      entries.push(entry);
    }
  }

  const groups = new Map();
  for (const entry of entries) {
    if (entry.status !== 'verified' || !entry.sha256) continue;
    const key = `${entry.byteLength}:${entry.sha256}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  const duplicates = [...groups.values()].filter((group) => group.length > 1);
  return {
    createdAt: Date.now(),
    attachmentCount: entries.length,
    verifiedCount: entries.filter((entry) => entry.status === 'verified').length,
    missingCount: entries.filter((entry) => entry.status === 'missing').length,
    unreadableCount: entries.filter((entry) => entry.status === 'unreadable').length,
    hashMismatchCount: entries.filter((entry) => entry.status === 'hash-mismatch').length,
    uniqueVerifiedAssetCount: groups.size,
    duplicateGroups: duplicates,
    entries,
  };
}

/** @param {string} pdfPath */
function hasSiblingMineruFilesSync(pdfPath) {
  if (!pdfPath) return false;
  const dir = path.dirname(pdfPath);
  const stem = path.basename(pdfPath, path.extname(pdfPath));
  if (!stem) return false;
  const candidates = [
    path.join(dir, `${stem}_content_list_v2.json`),
    path.join(dir, `${stem}_content_list.json`),
    path.join(dir, `${stem}_middle.json`),
    path.join(dir, `${stem}.md`),
  ];
  return candidates.some((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Infer optional translation variant (e.g. side-by-side) from attachment paths.
 * @param {Record<string, any>} attachment
 */
function inferAttachmentVariant(attachment) {
  if (attachment?.kind !== 'translated-pdf') return '';
  const candidates = [attachment.originalPath, attachment.storedPath, attachment.fileName];
  for (const candidate of candidates) {
    const text = String(candidate ?? '');
    if (/(?:^|[-_])(?:side-by-side|sbs)(?:[-_.]|$)/i.test(path.basename(text))) {
      return 'sbs';
    }
  }
  return '';
}

/**
 * Build a complete PDF filename normalization plan with conflict resolution,
 * safety status classification, and deterministic `planHash`.
 *
 * @param {Record<string, any>} library
 * @param {{
 *   paperIds?: string[] | null;
 *   attachmentIds?: string[] | null;
 *   roles?: string[] | null;
 *   overrideConfig?: Record<string, any> | null;
 *   appPaths?: { dataDir?: string } | null;
 *   pathPolicy?: { isWriteAllowed?: (target: string) => boolean } | null;
 *   activeRetainPdfPaperIds?: Iterable<string> | null;
 *   detectSiblingJson?: boolean;
 * }} [options]
 */
function buildPdfAssetNamePlan(library, options = {}) {
  const settings = library?.settings && typeof library.settings === 'object' ? library.settings : {};
  const appPaths = options.appPaths ?? null;
  const pathPolicy = options.pathPolicy ?? null;
  const detectSiblingJson = Boolean(options.detectSiblingJson);
  const activeRetainSet = new Set(options.activeRetainPdfPaperIds ?? []);

  let config;
  if (options.overrideConfig && typeof options.overrideConfig === 'object') {
    const validation = validatePdfNamingConfig(options.overrideConfig);
    if (!validation.valid) {
      throw new Error(validation.errors[0]?.message || 'Invalid PDF naming configuration');
    }
    config = validation.normalized;
  } else {
    config = resolvePdfNamingConfig(settings, null);
    const validation = validatePdfNamingConfig(config);
    if (!validation.valid) {
      throw new Error(validation.errors[0]?.message || 'Invalid PDF naming configuration');
    }
  }

  const paperFilter = Array.isArray(options.paperIds) && options.paperIds.length > 0
    ? new Set(options.paperIds.map((id) => String(id).trim()).filter(Boolean))
    : null;
  const attachmentFilter = Array.isArray(options.attachmentIds) && options.attachmentIds.length > 0
    ? new Set(options.attachmentIds.map((id) => String(id).trim()).filter(Boolean))
    : null;
  const roleFilter = Array.isArray(options.roles) && options.roles.length > 0
    ? new Set(options.roles.map((r) => (r === 'translated-pdf' ? 'translated' : r === 'pdf' ? 'original' : String(r))))
    : null;

  const papers = Array.isArray(library?.papers) ? library.papers : [];

  // 全局统计共享物理路径（覆盖全库，哪怕当前只筛选了部分文献）
  /** @type {Map<string, number>} */
  const pathRefCounts = new Map();
  for (const paper of papers) {
    for (const attachment of paper.attachments ?? []) {
      if (!attachment?.storedPath) continue;
      const key = comparablePath(attachment.storedPath);
      pathRefCounts.set(key, (pathRefCounts.get(key) ?? 0) + 1);
    }
  }

  // 第一遍：确定哪些附件纳入本次规划，以及每篇文献的主原版 stem
  /** @type {Array<{ paper: Record<string, any>; attachment: Record<string, any>; role: 'original' | 'translated'; dirKey: string; dirPath: string; currentName: string; fileExists: boolean; fileSize: number | null; ownership: boolean; shared: boolean; activeJob: boolean; writeAuthorized: boolean }>} */
  const selectedEntries = [];
  /** @type {Map<string, Set<string>>} */
  const plannedMovingKeysByDir = new Map();

  for (const paper of papers) {
    if (paperFilter && !paperFilter.has(paper.id)) continue;
    const attachments = Array.isArray(paper.attachments) ? paper.attachments : [];
    for (const attachment of attachments) {
      if (!attachment?.storedPath) continue;
      if (!['pdf', 'translated-pdf'].includes(attachment.kind) || attachment.ownership === 'external') continue;
      const role = attachment.kind === 'translated-pdf' ? 'translated' : 'original';
      if (attachmentFilter && !attachmentFilter.has(attachment.id)) continue;
      if (roleFilter && !roleFilter.has(role)) continue;

      const currentPath = path.resolve(String(attachment.storedPath));
      const dirPath = path.dirname(currentPath);
      const dirKey = comparablePath(dirPath);
      const currentName = path.basename(currentPath);

      let fileExists = false;
      /** @type {number | null} */
      let fileSize = typeof attachment.fileSize === 'number' ? attachment.fileSize : null;
      try {
        const stat = fs.statSync(currentPath);
        if (stat.isFile()) {
          fileExists = true;
          fileSize = stat.size;
        }
      } catch {
        fileExists = false;
      }

      const ownership = fileExists
        ? isRealManagedFilePathSync(currentPath, settings, appPaths)
        : isManagedPath(currentPath, settings, appPaths);
      const shared = (pathRefCounts.get(comparablePath(currentPath)) ?? 0) > 1;
      const activeJob = activeRetainSet.has(paper.id);
      const writeAuthorized = !pathPolicy?.isWriteAllowed || pathPolicy.isWriteAllowed(currentPath);

      selectedEntries.push({
        paper,
        attachment,
        role,
        dirKey,
        dirPath,
        currentName,
        fileExists,
        fileSize,
        ownership,
        shared,
        activeJob,
        writeAuthorized,
      });

      if (ownership && fileExists && !shared && !activeJob && writeAuthorized) {
        if (!plannedMovingKeysByDir.has(dirKey)) plannedMovingKeysByDir.set(dirKey, new Set());
        plannedMovingKeysByDir.get(dirKey).add(currentName.toLowerCase());
      }
    }
  }

  // 为每个涉及目录初始化占用表：磁盘现有文件 ∪ 未纳入本批改名的库内文件 − 本批可移动的旧文件名
  /** @type {Map<string, Set<string>>} */
  const occupiedByDir = new Map();
  const ensureDirOccupied = (dirKey, dirPath) => {
    if (occupiedByDir.has(dirKey)) return occupiedByDir.get(dirKey);
    const diskNames = readDirectoryOccupiedNamesSync(dirPath);
    const movingNames = plannedMovingKeysByDir.get(dirKey) ?? new Set();
    const occupied = new Set();
    for (const name of diskNames) {
      if (!movingNames.has(name)) occupied.add(name);
    }
    occupiedByDir.set(dirKey, occupied);
    return occupied;
  };

  // 先排原版再排译版（稳定顺序：createdAt ASC, id ASC），确保译版先拿到同篇主原版的规范化 stem
  const orderedEntries = [...selectedEntries].sort((left, right) => (
    (left.role === 'original' ? 0 : 1) - (right.role === 'original' ? 0 : 1)
    || (Number(left.attachment.createdAt) || 0) - (Number(right.attachment.createdAt) || 0)
    || String(left.attachment.id).localeCompare(String(right.attachment.id))
  ));

  /** @type {Map<string, string>} */
  const paperOriginalStem = new Map();

  // 预计算未被选中的原版 PDF 的规范 stem，确保仅筛选译版时 {originalStem} 依然准确！
  for (const paper of papers) {
    if (paperFilter && !paperFilter.has(paper.id)) continue;
    const primaryOriginal = (paper.attachments ?? []).find((att) => att?.kind === 'pdf' && att?.storedPath);
    const dirPath = primaryOriginal?.storedPath ? path.dirname(path.resolve(primaryOriginal.storedPath)) : '';
    const computed = buildNormalizedPdfFileName({
      paper,
      fallbackFileName: primaryOriginal?.originalPath || primaryOriginal?.fileName || '',
      role: 'original',
      stableId: primaryOriginal?.id || paper.id,
      pdfNamingConfig: config,
      directoryPath: dirPath,
    });
    paperOriginalStem.set(paper.id, computed.stem);
  }

  /** @type {Map<string, Record<string, any>>} */
  const operationByAttachmentId = new Map();

  for (const entry of orderedEntries) {
    const {
      paper,
      attachment,
      role,
      dirKey,
      dirPath,
      currentName,
      fileExists,
      fileSize,
      ownership,
      shared,
      activeJob,
      writeAuthorized,
    } = entry;
    const currentPath = path.resolve(String(attachment.storedPath));
    const occupied = ensureDirOccupied(dirKey, dirPath);
    const variant = inferAttachmentVariant(attachment);

    const isEligibleForRename = ownership && fileExists && !shared && !activeJob && writeAuthorized;
    const built = buildNormalizedPdfFileName({
      paper,
      fallbackFileName: attachment.originalPath || attachment.fileName || currentName,
      role,
      language: role === 'translated' ? attachment.language : paper.language,
      variant,
      originalStem: role === 'translated' ? (paperOriginalStem.get(paper.id) ?? '') : '',
      stableId: attachment.id,
      pdfNamingConfig: config,
      directoryPath: dirPath,
      occupiedNames: isEligibleForRename ? occupied : null,
    });

    if (role === 'original' && !paperOriginalStem.has(paper.id)) {
      paperOriginalStem.set(paper.id, built.stem);
    } else if (role === 'original' && isEligibleForRename) {
      // 若同文献主原版因冲突加了后缀或使用本批真实结果，以主原版最新 stem 供译版引用
      const primaryAtt = (paper.attachments ?? []).find((att) => att?.kind === 'pdf' && att?.storedPath);
      if (!primaryAtt || primaryAtt.id === attachment.id) {
        paperOriginalStem.set(paper.id, path.basename(built.fileName, '.pdf'));
      }
    }

    const proposedName = built.fileName;
    const proposedPath = path.join(dirPath, proposedName);
    const targetWriteAuthorized = !pathPolicy?.isWriteAllowed || pathPolicy.isWriteAllowed(proposedPath);
    const isExactMatch = currentName === proposedName;
    const isCaseOnlyRename = !isExactMatch && currentName.toLowerCase() === proposedName.toLowerCase();

    /** @type {'rename' | 'unchanged' | 'skipped-external' | 'skipped-unauthorized' | 'skipped-missing' | 'blocked-active-job' | 'skipped-shared'} */
    let executionStatus;
    let reason = '';
    if (!ownership) {
      executionStatus = 'skipped-external';
      reason = '外部文件不在受管目录内，不会改名';
    } else if (activeJob) {
      executionStatus = 'blocked-active-job';
      reason = '该文献正在执行 RetainPDF 翻译任务，已跳过';
    } else if (!fileExists) {
      executionStatus = 'skipped-missing';
      reason = '磁盘文件缺失，请先重新定位附件';
    } else if (shared) {
      executionStatus = 'skipped-shared';
      reason = '多条附件共享同一物理文件，已跳过以避免悬空引用';
    } else if (!writeAuthorized || !targetWriteAuthorized) {
      executionStatus = 'skipped-unauthorized';
      reason = '目录未获得写入授权，请在设置中重新选择目录';
    } else if (isExactMatch) {
      executionStatus = 'unchanged';
      reason = '已符合当前命名规则';
    } else {
      executionStatus = 'rename';
      reason = isCaseOnlyRename ? '仅大小写规范化（两阶段改名）' : '';
    }

    if (executionStatus === 'rename') {
      occupied.add(proposedName.toLowerCase());
    } else if (fileExists) {
      occupied.add(currentName.toLowerCase());
    }

    const hasSiblingJson = detectSiblingJson && role === 'original' && fileExists
      ? hasSiblingMineruFilesSync(currentPath)
      : false;

    operationByAttachmentId.set(attachment.id, {
      paperId: paper.id,
      paperTitle: paper.title || '',
      paperUpdatedAt: Number(paper.updatedAt) || 0,
      attachmentId: attachment.id,
      role: attachment.kind === 'translated-pdf' ? 'translated' : attachment.kind,
      language: attachment.language ?? null,
      currentPath,
      currentFileName: currentName,
      proposedPath,
      proposedFileName: proposedName,
      contentHash: attachment.contentHash ?? null,
      fileSize,
      action: isExactMatch ? 'unchanged' : 'rename-preview',
      executionStatus,
      reason,
      ownership,
      usedConflictSuffix: built.usedConflictSuffix,
      isCaseOnlyRename,
      hasSiblingJson,
    });
  }

  // 保持原始 paper/attachment 顺序输出，界面展示更自然
  const operations = selectedEntries
    .map((entry) => operationByAttachmentId.get(entry.attachment.id))
    .filter(Boolean);

  const summary = {
    total: operations.length,
    renameCount: operations.filter((item) => item.executionStatus === 'rename').length,
    originalRenameCount: operations.filter((item) => item.executionStatus === 'rename' && item.role !== 'translated').length,
    translatedRenameCount: operations.filter((item) => item.executionStatus === 'rename' && item.role === 'translated').length,
    unchangedCount: operations.filter((item) => item.executionStatus === 'unchanged').length,
    externalCount: operations.filter((item) => item.executionStatus === 'skipped-external').length,
    missingCount: operations.filter((item) => item.executionStatus === 'skipped-missing').length,
    blockedCount: operations.filter((item) => item.executionStatus === 'blocked-active-job').length,
    sharedCount: operations.filter((item) => item.executionStatus === 'skipped-shared').length,
    unauthorizedCount: operations.filter((item) => item.executionStatus === 'skipped-unauthorized').length,
  };

  const hashPayload = operations
    .filter((item) => item.executionStatus === 'rename')
    .map((item) => ({
      attachmentId: item.attachmentId,
      paperId: item.paperId,
      paperUpdatedAt: item.paperUpdatedAt,
      currentPath: item.currentPath,
      proposedPath: item.proposedPath,
      contentHash: item.contentHash,
      fileSize: item.fileSize,
    }));
  const planHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ namingVersion: 2, config, items: hashPayload }))
    .digest('hex');

  return {
    createdAt: Date.now(),
    namingVersion: 2,
    planHash,
    config,
    operations,
    renameCount: summary.renameCount,
    externalCount: summary.externalCount,
    summary,
  };
}

/**
 * Legacy-compatible array helper returning the planned operations list.
 * @param {Record<string, any>} library
 * @param {Record<string, any>} [options]
 */
function planPdfAssetNames(library, options = {}) {
  return buildPdfAssetNamePlan(library, options).operations;
}

module.exports = {
  buildPdfAssetFileName,
  buildPdfAssetNamePlan,
  inspectPdfAssets,
  isManagedPath,
  isRealManagedFilePath,
  isRealManagedFilePathSync,
  planPdfAssetNames,
};
