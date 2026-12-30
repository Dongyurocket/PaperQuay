const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const { buildEmbeddingModelKey, resolveEmbeddingConfigFromDocument } = require('../../src/shared/embeddingConfig.cjs');
const { resolveReaderConfigSecrets } = require('./secretStorage.cjs');
const { applyRagStatusFilter } = require('./libraryRagStatusFilter.cjs');
const { resolveAttachmentFilters, invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const { paperMatches, sortPapers } = require('./libraryStore.cjs');
const { cleanString, ensureFile, fileNameFromPath, hashFile, id, isPdf, now, safeFileName } = require('./utils.cjs');
const { DEFAULT_JSON_MAX_BYTES, DEFAULT_JSON_TIMEOUT_MS, resolveLimit } = require('./httpIO.cjs');
const { resolveTranslatedPdfStorageDir } = require('./translatedPdfAttachments.cjs');
const { mergeAndValidateLibraryNamingSettings } = require('../shared/pdfNamingEngine.cjs');
const { findDuplicatePaper, buildImportedAttachmentFileName, applyPaperMetadataPatch, buildImportedPaperRecord } = require('../shared/libraryDomain.cjs');
const { normalizePaperTier } = require('./metadataValidation.cjs');
const {
  CROSSREF_CONCURRENCY,
  createConcurrencyLimiter,
  createLibraryMetadataCommands,
  emitLibraryReferenceProgress,
  fetchCrossrefReferences,
} = require('./libraryMetadata.cjs');
const { createLibraryAttachmentCommands, managedFilesForDeletion } = require('./libraryAttachments.cjs');
const { createLibraryCategoryCommands, normalizeCategoryIds, validatedUserCategoryIds } = require('./libraryCategories.cjs');
const { sanitizeAndValidateLibrarySettingsInput } = require('./appSettingsCommands.cjs');
const { createMetadataStoreWithOpenAlexSecret, migrateLegacyOpenAlexApiKey } = require('./appSettings.cjs');
const { createPaperRagLock } = require('./ragMembership.cjs');
const {
  cleanupPaperMineruCaches,
  paperMatchesMineruStatusFilter,
  withPaperRagLocks,
} = require('./mineruCacheCommands.cjs');
const { comparablePath } = require('../shared/pathUtils.cjs');

const DEFAULT_PDF_IMPORT_MAX_BYTES = 512 * 1024 * 1024;

function isSamePath(left, right) {
  return comparablePath(left) === comparablePath(right);
}

function isSubPath(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function pathExists(filePath) {
  return fsp.access(filePath).then(() => true).catch(() => false);
}

async function copyFileIfNeeded(sourcePath, targetPath) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });

  if (await pathExists(targetPath)) {
    if ((await hashFile(sourcePath)) !== (await hashFile(targetPath))) {
      throw new Error(`Storage migration target contains different data: ${targetPath}`);
    }
    return false;
  }

  await fsp.copyFile(sourcePath, targetPath, require('node:fs').constants.COPYFILE_EXCL);
  return true;
}

async function migrateLibraryStorageDirectory(library, previousStorageDir, nextStorageDir) {
  const previousDir = cleanString(previousStorageDir);
  const targetDir = cleanString(nextStorageDir);

  if (!previousDir || !targetDir || isSamePath(previousDir, targetDir)) {
    return { copiedFiles: 0, updatedAttachments: 0, changedPaperIds: [] };
  }

  await fsp.mkdir(targetDir, { recursive: true });
  let copiedFiles = 0;
  let updatedAttachments = 0;
  const changedPaperIds = new Set();

  const canCopyWholeDirectory =
    !isSubPath(previousDir, targetDir) &&
    !isSubPath(targetDir, previousDir);

  if (canCopyWholeDirectory && await pathExists(previousDir)) {
    await fsp.cp(previousDir, targetDir, {
      recursive: true,
      force: false,
      errorOnExist: false,
    });
  }

  for (const paper of library.papers) {
    for (const attachment of paper.attachments ?? []) {
      if (!attachment?.storedPath) {
        continue;
      }

      const storedPath = attachment.storedPath;
      const relativePath = cleanString(attachment.relativePath) ||
        (isSubPath(previousDir, storedPath) ? path.relative(previousDir, storedPath) : '');

      if (!relativePath || !isSubPath(previousDir, storedPath)) {
        continue;
      }

      const nextPath = path.join(targetDir, relativePath);

      if (!isSamePath(storedPath, nextPath)) {
        if (await pathExists(storedPath)) {
          copiedFiles += await copyFileIfNeeded(storedPath, nextPath) ? 1 : 0;
        }

        attachment.storedPath = nextPath;
        attachment.relativePath = relativePath;
        attachment.fileName = attachment.fileName || fileNameFromPath(nextPath);
        attachment.missing = !(await pathExists(nextPath));
        updatedAttachments += 1;
        paper.updatedAt = now();
        changedPaperIds.add(paper.id);
      }
    }
  }

  return { copiedFiles, updatedAttachments, changedPaperIds: [...changedPaperIds] };
}

async function migrateTranslatedPdfDirectory(library, previousDir, nextDir, storageDir) {
  const prev = cleanString(previousDir);
  const next = cleanString(nextDir);

  if (!prev || !next || isSamePath(prev, next)) {
    return { copiedFiles: 0, updatedAttachments: 0, changedPaperIds: [] };
  }

  await fsp.mkdir(next, { recursive: true });
  let copiedFiles = 0;
  let updatedAttachments = 0;
  const changedPaperIds = new Set();

  for (const paper of library.papers) {
    for (const attachment of paper.attachments ?? []) {
      if (attachment?.kind !== 'translated-pdf' || !attachment?.storedPath) {
        continue;
      }

      const storedPath = attachment.storedPath;
      if (!isSubPath(prev, storedPath) && !isSamePath(path.dirname(storedPath), prev)) {
        continue;
      }

      const fileName = fileNameFromPath(storedPath);
      const nextPath = path.join(next, fileName);

      if (!isSamePath(storedPath, nextPath)) {
        if (await pathExists(storedPath)) {
          copiedFiles += (await copyFileIfNeeded(storedPath, nextPath)) ? 1 : 0;
        }

        attachment.storedPath = nextPath;
        if (storageDir && isSubPath(storageDir, nextPath)) {
          attachment.relativePath = path.relative(storageDir, nextPath).replace(/\\/g, '/');
        } else {
          attachment.relativePath = null;
        }
        attachment.fileName = attachment.fileName || fileName;
        attachment.missing = !(await pathExists(nextPath));
        updatedAttachments += 1;
        paper.updatedAt = now();
        changedPaperIds.add(paper.id);
      }
    }
  }

  return { copiedFiles, updatedAttachments, changedPaperIds: [...changedPaperIds] };
}

function createLibraryCommands(context) {
  const { appPaths, appSettings, graphSnapshotCache, pathPolicy, qaSessionStore, ragStore, store } = context;
  const withPaperRagLock = typeof context.withPaperRagLock === 'function'
    ? context.withPaperRagLock
    : createPaperRagLock().withPaperRagLock;
  const httpLimits = {
    timeoutMs: resolveLimit(context.httpLimits?.metadataTimeoutMs, DEFAULT_JSON_TIMEOUT_MS),
    maxBytes: resolveLimit(context.httpLimits?.metadataMaxBytes, DEFAULT_JSON_MAX_BYTES),
  };
  const maxImportBytes = resolveLimit(context.importLimits?.maxPdfBytes, DEFAULT_PDF_IMPORT_MAX_BYTES);
  const scheduleCrossrefFetch = createConcurrencyLimiter(CROSSREF_CONCURRENCY);
  const readCurrentSettings = () => (typeof store.loadSettings === 'function' ? store.loadSettings() : store.load().settings);

  const metadataStore = createMetadataStoreWithOpenAlexSecret({ appSettings, store });

  const cleanupPaperQaSessions = async (paperId) => {
    if (typeof qaSessionStore?.deleteSessionsForPaper !== 'function') return;
    try { await qaSessionStore.deleteSessionsForPaper(paperId); }
    catch (error) { console.warn(`[PaperQuay] Failed to remove QA sessions for deleted paper ${paperId}.`, error); }
  };
  // 2 秒 TTL 掩盖连续查询，并在所有 RAG/成员/附件/回收写入后主动失效。
  const ragStatusCache = context.ragStatusCache ?? (context.ragStatusCache = { at: 0, statuses: null });
  const invalidateRagStatusCache = () => { ragStatusCache.at = 0; ragStatusCache.statuses = null; };
  if (typeof context.invalidateRagStatusCache !== 'function') context.invalidateRagStatusCache = invalidateRagStatusCache;

  const resolveRagEmbeddingModelKey = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(appPaths.configPath, 'utf8'));
      const config = resolveEmbeddingConfigFromDocument({
        settings: raw.settings || {},
        secrets: resolveReaderConfigSecrets(raw, appPaths) || {},
      }, { requireApiKey: false });
      return config ? buildEmbeddingModelKey(config) : null;
    } catch {
      return null;
    }
  };

  const readRagStatuses = async () => {
    if (!ragStore || ragStore.available === false || typeof ragStore.listIndexStatuses !== 'function') {
      return null;
    }
    const nowMs = Date.now();
    if (ragStatusCache.statuses && nowMs - ragStatusCache.at < 2000) {
      return ragStatusCache.statuses;
    }
    try {
      const statuses = await ragStore.listIndexStatuses();
      ragStatusCache.statuses = Array.isArray(statuses) ? statuses : [];
      ragStatusCache.at = nowMs;
      return ragStatusCache.statuses;
    } catch (error) {
      console.warn('[paperquay] Failed to read RAG index statuses for library filtering.', error);
      return null;
    }
  };

  /** 只在实际带了 ragStatus 时读 RAG 库；普通列表查询不受影响。 */
  const withRagStatusFilter = async (request) => {
    if (!request || request.ragStatus == null) {
      return { request, ragStatusAvailable: null };
    }
    const snapshot = typeof store.listRagStatusSnapshot === 'function'
      ? store.listRagStatusSnapshot()
      : [];
    const statuses = await readRagStatuses();
    return {
      request: applyRagStatusFilter(request, {
        papers: snapshot,
        statuses,
        ragAvailable: statuses !== null,
        embeddingModelKey: resolveRagEmbeddingModelKey(),
      }),
      ragStatusAvailable: statuses !== null,
    };
  };

  /**
   * storageDir/translatedPdfDir 会成为 pathPolicy 的信任根，不能由渲染层
   * 直接改成任意目录；新目录必须已通过目录对话框授权（或位于 dataDir 内）。
   */
  const assertSettingsPathAllowed = (nextValue, previousValue, mode) => {
    const next = cleanString(nextValue);
    const previous = cleanString(previousValue);
    if (!next || next === previous || !pathPolicy) return;

    const allowed = mode === 'write'
      ? pathPolicy.isWriteAllowed(next)
      : pathPolicy.isReadAllowed(next);
    if (!allowed) {
      throw new Error(`Settings path is not allowed without a directory picker: ${next}`);
    }
  };

  /**
   * zoteroLocalDataDir 的唯一所有者是应用设置文档；library_settings 只作为
   * 旧版本兼容镜像。读取时始终覆盖为规范值，避免两份值漂移。
   */
  const withCanonicalZoteroDir = (settings) => {
    if (!appSettings || !settings) return settings;
    let next = settings;
    try {
      const canonical = appSettings.getPublic().zoteroLocalDataDir;
      if (canonical) next = { ...next, zoteroLocalDataDir: canonical };
    } catch {}
    return { ...next, openAlexApiKey: '' };
  };

  const resolvePaperRequest = async (request, library) => {
    if (!['hasPdf', 'hasTranslatedPdf', 'missingFile'].some((key) => typeof request[key] === 'boolean')) {
      return { request, applyToPapers: (papers) => papers };
    }
    if (library) {
      return resolveAttachmentFilters(request, library, {
        cache: context.attachmentAvailabilityCache,
      });
    }
    // 附件筛选只需 paper id + 附件行；不要为了 stat 水合整个文库。
    const { paperIds, attachments } = store.listAttachmentFilterSnapshot();
    const attachmentsByPaper = new Map();
    for (const attachment of attachments) {
      const list = attachmentsByPaper.get(attachment.paperId);
      if (list) list.push(attachment);
      else attachmentsByPaper.set(attachment.paperId, [attachment]);
    }
    return resolveAttachmentFilters(request, {
      settings: store.loadSettings(),
      papers: paperIds.map((id) => ({ id, attachments: attachmentsByPaper.get(id) ?? [] })),
    }, {
      cache: context.attachmentAvailabilityCache,
    });
  };

  const commands = {
    ...createLibraryMetadataCommands({ store: metadataStore, httpLimits, graphSnapshotCache }),
    ...createLibraryAttachmentCommands(context),
    ...createLibraryCategoryCommands({ store }),

    async library_init() {
      migrateLegacyOpenAlexApiKey({ appSettings, store });
      // 首屏只返回设置与分类计数；文献列表由 library_query_papers 分页拉取，
      // 避免启动时把整库（含作者/标签/附件/摘要）水合进渲染进程。
      return {
        settings: withCanonicalZoteroDir(readCurrentSettings()),
        categories: store.listCategoriesWithCounts(),
      };
    },

    async library_get_settings() {
      migrateLegacyOpenAlexApiKey({ appSettings, store });
      return withCanonicalZoteroDir(readCurrentSettings());
    },

    async library_update_settings({ settings }) {
      const currentSettings = readCurrentSettings();
      const previousStorageDir = currentSettings.storageDir;
      const previousTranslatedDir = resolveTranslatedPdfStorageDir(currentSettings, appPaths);

      assertSettingsPathAllowed(settings.storageDir, previousStorageDir, 'write');
      assertSettingsPathAllowed(settings.translatedPdfDir, currentSettings.translatedPdfDir, 'write');
      settings = sanitizeAndValidateLibrarySettingsInput(settings, currentSettings, {
        appPaths,
        appSettings,
        pathPolicy,
        store,
      });
      if (appSettings && Object.prototype.hasOwnProperty.call(settings, 'zoteroLocalDataDir')) {
        try {
          const zoteroResult = appSettings.patchZoteroDir(settings.zoteroLocalDataDir, {
            expectedRevision: appSettings.getPublic().revision,
          });
          if (!zoteroResult.ok) throw new Error(zoteroResult.message || 'Failed to update the Zotero data directory');
          settings = { ...settings, zoteroLocalDataDir: zoteroResult.zoteroLocalDataDir };
        } catch (error) {
          console.warn('[paperquay] Failed to persist the Zotero data directory in app settings.', error);
        }
      }

      /** @type {Record<string, any>} */
      const nextSettings = {
        ...mergeAndValidateLibraryNamingSettings(currentSettings, settings),
        importMode: settings.importMode || currentSettings.importMode,
        ...(appSettings ? { openAlexApiKey: '' } : {}),
      };
      const nextStorageDir = nextSettings.storageDir;
      const nextTranslatedDir = resolveTranslatedPdfStorageDir(nextSettings, appPaths);
      const needsStorageMigration = Boolean(
        cleanString(previousStorageDir) && cleanString(nextStorageDir) && !isSamePath(previousStorageDir, nextStorageDir),
      );
      const needsTranslatedMigration = Boolean(
        cleanString(previousTranslatedDir) && cleanString(nextTranslatedDir) && !isSamePath(previousTranslatedDir, nextTranslatedDir),
      );
      const changedPaperIds = new Set();
      let libraryForMigration = null;

      if (needsStorageMigration || needsTranslatedMigration) {
        libraryForMigration = store.load();
        libraryForMigration.settings = nextSettings;
      }

      if (nextStorageDir) {
        if (needsStorageMigration && libraryForMigration) {
          const migration = await migrateLibraryStorageDirectory(libraryForMigration, previousStorageDir, nextStorageDir);
          for (const paperId of migration.changedPaperIds) changedPaperIds.add(paperId);
        }
        await fsp.mkdir(nextStorageDir, { recursive: true });
      }

      if (needsTranslatedMigration && libraryForMigration) {
        const migration = await migrateTranslatedPdfDirectory(
          libraryForMigration,
          previousTranslatedDir,
          nextTranslatedDir,
          nextStorageDir,
        );
        for (const paperId of migration.changedPaperIds) changedPaperIds.add(paperId);
      }

      // 只写 library_settings 与被迁移改写过附件路径的文献；不再整库 DELETE + 重插。
      const persistedSettings = { ...nextSettings };
      if (appSettings) {
        delete persistedSettings.openAlexApiKey;
      }
      await store.saveSettings(persistedSettings);
      if (libraryForMigration) {
        for (const paperId of changedPaperIds) {
          const paper = libraryForMigration.papers.find((item) => item.id === paperId);
          if (paper) store.savePaper(paper);
        }
        if (typeof store.reconcilePdfAssets === 'function') store.reconcilePdfAssets();
      }
      if (changedPaperIds.size > 0) invalidateAttachmentAvailability();
      return nextSettings;
    },

    async library_list_papers({ request = {} }) {
      const library = store.load();
      const filtered = await withRagStatusFilter(request);
      const resolved = await resolvePaperRequest(filtered.request, library);
      const limit = Math.max(1, Math.min(5000, resolved.request.limit ?? 300));
      return resolved.applyToPapers(
        sortPapers(
          library.papers.filter((paper) => (
            paperMatches(paper, resolved.request, library)
            && paperMatchesMineruStatusFilter(paper, resolved.request)
          )),
          resolved.request,
        ).slice(0, limit),
      );
    },

    /**
     * SQL 分页查询（P2-1）：筛选/搜索/排序/分页下推到 SQLite，返回
     * { papers, total, offset, limit }；total 为当前筛选的完整匹配数，不受分页限制。
     */
    async library_query_papers({ request = {} }) {
      const filtered = await withRagStatusFilter(request);
      const resolved = await resolvePaperRequest(filtered.request);
      const result = store.queryPapers(resolved.request);
      return {
        ...result,
        papers: resolved.applyToPapers(result.papers),
        // null 表示本次未按 RAG 状态筛选；false 表示 RAG 库不可用，前端给出提示。
        ragStatusAvailable: filtered.ragStatusAvailable,
      };
    },

    /** 单条文献查询：跨文献跳转不受 library_list_papers 的 1000 条截断影响。 */
    async library_get_paper({ paperId }) {
      const idValue = cleanString(paperId);
      if (!idValue) return null;
      return store.getPaper(idValue);
    },

    /** 单篇列表摘要：阅读进度/收藏等增量刷新只取列表字段，不返回正文大字段。 */
    async library_get_paper_summary({ paperId }) {
      const idValue = cleanString(paperId);
      if (!idValue) return null;
      return store.getPaperSummary(idValue);
    },

    /**
     * 批量更新在同一事务中完成，只移除直接分类关系。
     * @param {{ request?: Record<string, any> }} args
     */
    async library_batch_update_papers({ request = {} }) {
      const paperIds = [...new Set((Array.isArray(request.paperIds) ? request.paperIds : [])
        .map(cleanString)
        .filter(Boolean))];
      if (paperIds.length === 0) return { papers: [], updated: 0 };

      const favorite = typeof request.isFavorite === 'boolean' ? request.isFavorite : undefined;
      const addCategoryId = cleanString(request.addCategoryId);
      const removeCategoryId = cleanString(request.removeCategoryId);
      if (addCategoryId && removeCategoryId === addCategoryId) throw new Error('Conflicting category changes');
      const hasTier = Object.prototype.hasOwnProperty.call(request, 'tier') && request.tier !== undefined;
      const normalizedTier = hasTier ? normalizePaperTier(request.tier) : undefined;
      if (favorite === undefined && !addCategoryId && !removeCategoryId && !hasTier) {
        throw new Error('isFavorite, addCategoryId, removeCategoryId, or tier is required');
      }
      for (const categoryId of [addCategoryId, removeCategoryId].filter(Boolean)) {
        const category = store.getCategory(categoryId);
        if (!category || category.isSystem) {
          throw new Error(`Invalid user category: ${categoryId}`);
        }
      }

      const skipped = new Set();
      const papers = store.applyPaperChanges({
        requireVersion: false,
        changes: paperIds.map((paperId) => ({
          paperId,
          change(paper) {
            if (removeCategoryId && !paper.categoryIds.includes(removeCategoryId) && !addCategoryId && !hasTier && favorite === undefined) {
              skipped.add(paperId);
              return false;
            }
            if (favorite !== undefined) paper.isFavorite = favorite;
            if (addCategoryId && !paper.categoryIds.includes(addCategoryId)) {
              paper.categoryIds.push(addCategoryId);
            }
            if (removeCategoryId) {
              paper.categoryIds = paper.categoryIds.filter(id => id !== removeCategoryId);
            }
            if (hasTier) paper.tier = normalizedTier;
          },
        })),
      }).filter(paper => !skipped.has(paper.id));
      return { papers, updated: papers.length };
    },

    /**
     * 提交删除事务后清理独占托管文件与 RAG 索引，清理失败单独上报。
     * @param {{ request?: Record<string, any> }} args
     */
    async library_batch_delete_papers({ request = {} }) {
      const paperIds = [...new Set((Array.isArray(request.paperIds) ? request.paperIds : []).map(cleanString).filter(Boolean))];
      if (paperIds.length === 0) return { deleted: 0, ragFailures: [], fileFailures: [] };

      let papers = [];
      let managedFiles = [];
      let deleted = 0;
      const ragFailures = [];
      await withPaperRagLocks(withPaperRagLock, paperIds, async () => {
        papers = paperIds.map((paperId) => store.getPaper(paperId)).filter(Boolean);
        if (request.deleteFiles === true && papers.length > 0) {
          managedFiles = await managedFilesForDeletion(papers, store, readCurrentSettings(), appPaths);
        }
        deleted = store.deletePapers(paperIds);
        invalidateAttachmentAvailability();
        invalidateRagStatusCache();
        if (ragStore && ragStore.available !== false && typeof ragStore.removeDocumentIndex === 'function') {
          for (const paper of papers) {
            try { await ragStore.removeDocumentIndex({ documentKey: paper.id }); }
            catch (error) { ragFailures.push({ paperId: paper.id, error: error instanceof Error ? error.message : String(error) }); }
          }
        }
      });

      for (const paperId of paperIds) await cleanupPaperQaSessions(paperId);
      const fileFailures = [];
      for (const filePath of managedFiles) {
        try { await fsp.rm(filePath, { force: true }); }
        catch (error) { fileFailures.push({ path: filePath, error: error instanceof Error ? error.message : String(error) }); }
      }
      if (papers.length > 0) {
        await cleanupPaperMineruCaches({ appPaths, appSettings, pathPolicy, store, deletedPapers: papers }).catch((error) => {
          console.warn('[PaperQuay] Failed to clean MinerU caches for batch deleted papers.', error);
        });
      }
      return { deleted, ragFailures, fileFailures };
    },

    /** 与 library_query_papers 同筛选同排序，仅分批枚举 id（供全选/批量目标管理，P2-2）。 */
    async library_list_paper_ids({ request = {} }) {
      const filtered = await withRagStatusFilter(request);
      const resolved = await resolvePaperRequest(filtered.request);
      return store.listPaperIds(resolved.request);
    },

    /** 当前筛选的完整匹配计数（供全选三态与批量目标校验，P2-2）。 */
    async library_count_papers({ request = {} }) {
      const filtered = await withRagStatusFilter(request);
      const resolved = await resolvePaperRequest(filtered.request);
      return store.countPapers(resolved.request);
    },

    async library_reorder_papers({ request }) {
      const paperIds = [...new Set((Array.isArray(request?.paperIds) ? request.paperIds : []).map(cleanString).filter(Boolean))];
      if (paperIds.length === 0) return;
      if (typeof store.reorderPapers === 'function') { store.reorderPapers(paperIds); return; }
      store.savePaperSortOrders(paperIds.map((paperId, sortOrder) => ({ paperId, sortOrder })));
    },

    async library_import_pdfs({ request }, event) {
      if (request.source != null && request.source !== 'local' && request.source !== 'zotero') {
        throw new Error('Invalid import source');
      }
      const library = store.load();
      const results = [];
      const moveSourcesAfterCommit = [];
      /** @type {Map<string, { moveSourcePath: string | null; copiedStoredPath: string | null }>} */
      const pendingFilesByPaperId = new Map();
      const storageDir = library.settings.storageDir || path.join(appPaths.dataDir, 'paperquay-data');
      await fsp.mkdir(storageDir, { recursive: true });

      for (const sourcePath of request.paths ?? []) {
        const normalizedSourcePath = path.resolve(cleanString(sourcePath));
        let copiedStoredPath = null;
        try {
          if (!isPdf(normalizedSourcePath)) throw new Error('Only PDF files can be imported');
          // 只允许导入文库/缓存/Zotero 目录或用户通过对话框、拖放显式选择的 PDF。
          if (pathPolicy && !pathPolicy.isReadAllowed(normalizedSourcePath)) {
            throw new Error(`Import source is outside the allowed paths: ${normalizedSourcePath}`);
          }
          await ensureFile(normalizedSourcePath);
          const sourceStat = await fsp.stat(normalizedSourcePath);
          if (sourceStat.size > maxImportBytes) {
            throw new Error(`PDF exceeds the import size limit (${maxImportBytes} bytes): ${normalizedSourcePath}`);
          }
          const contentHash = await hashFile(normalizedSourcePath);
          const metadata = request.metadata?.[sourcePath] ?? {};
          const duplicateMatch = findDuplicatePaper({ papers: library.papers, contentHash, doi: metadata.doi, title: metadata.title });
          if (duplicateMatch) {
            results.push({ sourcePath, paper: duplicateMatch.paper, duplicated: true, existingPaperId: duplicateMatch.paper.id, status: 'duplicate', message: 'Duplicate PDF' });
            continue;
          }

          const paperId = id('paper');
          const originalFileName = safeFileName(fileNameFromPath(normalizedSourcePath));
          const attachmentId = id('att');
          let storedPath = normalizedSourcePath;
          let relativePath = null;
          const importMode = request.importMode || library.settings.importMode;

          if (importMode !== 'keep') {
            const storedName = buildImportedAttachmentFileName({
              settings: library.settings, paperId, attachmentId, fileName: originalFileName, metadata, storageDir,
            });
            storedPath = path.join(storageDir, storedName);
            if (await pathExists(storedPath)) throw new Error(`PDF destination already exists: ${storedPath}`);
            await fsp.copyFile(normalizedSourcePath, storedPath, require('node:fs').constants.COPYFILE_EXCL);
            copiedStoredPath = storedPath;
            relativePath = path.relative(storageDir, storedPath);
          }

          const stat = await fsp.stat(storedPath);
          const preserveOriginalPath = library.settings.preserveOriginalPath !== false;
          const paper = buildImportedPaperRecord({
            paperId, attachmentId, metadata,
            source: request.source === 'zotero' ? 'zotero' : 'local',
            sortOrder: Math.min(0, ...library.papers.map((item) => item.sortOrder ?? 0)) - 1,
            categoryIds: request.targetCategoryId ? [request.targetCategoryId] : [],
            attachment: {
              ownership: importMode === 'keep' ? 'external' : 'managed',
              originalPath: preserveOriginalPath ? normalizedSourcePath : null,
              originalFileName, storedPath, relativePath,
              fileName: importMode !== 'keep' ? path.basename(storedPath) : originalFileName,
              fileSize: stat.size, contentHash,
            },
          });
          library.papers.push(paper);
          if (copiedStoredPath) {
            pendingFilesByPaperId.set(paperId, { moveSourcePath: importMode === 'move' ? normalizedSourcePath : null, copiedStoredPath });
          }
          results.push({ sourcePath, paper, duplicated: false, existingPaperId: null, status: 'imported', message: 'Imported' });
        } catch (error) {
          if (copiedStoredPath) await fsp.rm(copiedStoredPath, { force: true }).catch(() => {});
          results.push({ sourcePath, paper: null, duplicated: false, existingPaperId: null, status: 'failed', message: error instanceof Error ? error.message : String(error) });
        }
      }

      const targetCategoryId = cleanString(request.targetCategoryId) || null;
      const targetCategory = targetCategoryId
        ? library.categories.find((item) => item.id === targetCategoryId) ?? null
        : null;
      const initialRagEnabled = typeof request.ragEnabled === 'boolean'
        ? request.ragEnabled
        : (targetCategory && !targetCategory.isSystem && targetCategory.defaultRagEnabled === false ? false : true);

      // 只插入本次新增的文献；move 模式下仅在 DB 持久化成功后才将源文件加入待删队列。
      for (const result of results) {
        if (result.status !== 'imported' || !result.paper) continue;
        const pending = pendingFilesByPaperId.get(result.paper.id);
        try {
          if (typeof store.saveImportedPaper === 'function') {
            store.saveImportedPaper(result.paper, { ragEnabled: initialRagEnabled });
          } else {
            store.savePaper(result.paper);
            if (!initialRagEnabled && typeof store.setPapersRagEnabled === 'function') {
              store.setPapersRagEnabled([result.paper.id], false);
            }
            result.paper.ragEnabled = initialRagEnabled;
          }
          if (pending?.moveSourcePath) moveSourcesAfterCommit.push(pending.moveSourcePath);
        } catch (error) {
          if (pending?.copiedStoredPath) await fsp.rm(pending.copiedStoredPath, { force: true }).catch(() => {});
          result.paper = null;
          result.status = 'failed';
          result.message = error instanceof Error ? error.message : String(error);
        }
      }
      for (const sourcePath of moveSourcesAfterCommit) {
        await fsp.rm(sourcePath, { force: true }).catch((error) => {
          console.warn(`[PaperQuay] Imported file is stored but the original could not be removed: ${sourcePath}`, error);
        });
      }
      if (results.some((result) => result.status === 'imported')) { invalidateAttachmentAvailability(); invalidateRagStatusCache(); }
      for (const result of results) {
        const paper = result.status === 'imported' ? result.paper : null;
        if (!paper?.id || !paper.doi) {
          continue;
        }

        scheduleCrossrefFetch(async () => {
          const refs = await fetchCrossrefReferences(paper.doi, paper.id, httpLimits);
          // Persist even empty results so papers.references_fetched_at records the negative cache (KG-04).
          store.saveReferences(paper.id, refs);
          graphSnapshotCache?.invalidate?.();
          if (refs.length > 0) {
            emitLibraryReferenceProgress(event?.sender, {
              status: 'done',
              current: 1,
              total: 1,
              paperId: paper.id,
              title: paper.title,
              fetched: refs.length,
              skipped: 0,
              failed: 0,
            });
          }
        }).catch((error) => {
          console.warn(`[PaperQuay] Failed to fetch Crossref references for imported paper ${paper.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      return results;
    },

    async library_update_paper({ request }) {
      // 与 MCP update_paper 共用同一套字段白名单/规范化；language: '' 与 null 均清空。
      const updatePaperFields = (paper) => applyPaperMetadataPatch(paper, request);

      // 详情表单携带读取时的版本，aiSummary 写回还可携带 sourceRevision 防止换版后迟到摘要覆盖。
      const expectedUpdatedAt = request.expectedUpdatedAt;
      const hasExpectedUpdatedAt = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null;
      const rawExpectedSourceRevision = request.expectedSourceRevision !== undefined && request.expectedSourceRevision !== null
        ? request.expectedSourceRevision
        : request.sourceRevision;
      const hasExpectedSourceRevision = rawExpectedSourceRevision !== undefined && rawExpectedSourceRevision !== null;
      const isAiSummaryUpdate = Object.prototype.hasOwnProperty.call(request, 'aiSummary') && request.aiSummary !== undefined;

      const guardsCategories = request.expectedCategoryIds !== undefined || request.categoryIds !== undefined;
      if (typeof store.applyPaperChange === 'function' || guardsCategories || hasExpectedUpdatedAt || hasExpectedSourceRevision || isAiSummaryUpdate) {
        return store.applyPaperChange({
          paperId: request.paperId,
          expectedUpdatedAt,
          requireVersion: guardsCategories || hasExpectedUpdatedAt,
          ...(hasExpectedSourceRevision ? { expectedSourceRevision: rawExpectedSourceRevision } : {}),
          change(paper) {
            if (guardsCategories) {
              const expected = new Set(normalizeCategoryIds(request.expectedCategoryIds));
              if (paper.categoryIds.length !== expected.size || paper.categoryIds.some(id => !expected.has(id))) {
                throw Object.assign(new Error('PAPER_CONFLICT: paper categories changed. Reload the paper.'), { code: 'PAPER_CONFLICT' });
              }
              if (request.categoryIds !== undefined) {
                paper.categoryIds = validatedUserCategoryIds(store, request.categoryIds);
              }
            }
            updatePaperFields(paper);
          },
        });
      }

      const paper = store.getPaper(request.paperId);
      if (!paper) throw new Error('Paper does not exist');
      updatePaperFields(paper);
      paper.updatedAt = Math.max(now(), Number(paper.updatedAt || 0) + 1);
      store.savePaper(paper);
      return paper;
    },

    async library_delete_paper({ request }) {
      const targetPaperId = cleanString(request.paperId);
      let paper = null;
      let managedFilesToDelete = [];
      await withPaperRagLock(targetPaperId, async () => {
        paper = store.getPaper(targetPaperId);
        if (request.deleteFiles === true && paper) {
          managedFilesToDelete = await managedFilesForDeletion([paper], store, readCurrentSettings(), appPaths);
        }
        store.deletePaper(targetPaperId);
        invalidateAttachmentAvailability();
        invalidateRagStatusCache();
        if (ragStore && ragStore.available !== false && typeof ragStore.removeDocumentIndex === 'function') {
          await Promise.resolve().then(() => ragStore.removeDocumentIndex({ documentKey: targetPaperId })).catch((error) => {
            console.warn(`[PaperQuay] Failed to remove the RAG index for deleted paper ${targetPaperId}.`, error);
          });
        }
      });
      const fileFailures = [];
      for (const filePath of managedFilesToDelete) {
        await fsp.rm(filePath, { force: true }).catch((error) => {
          fileFailures.push({ path: filePath, error: error instanceof Error ? error.message : String(error) });
        });
      }
      if (fileFailures.length > 0) console.warn(`[PaperQuay] Failed to clean managed files for ${targetPaperId}.`, fileFailures);
      await cleanupPaperQaSessions(targetPaperId);
      if (paper) {
        await cleanupPaperMineruCaches({ appPaths, appSettings, pathPolicy, store, deletedPapers: [paper] }).catch((error) => {
          console.warn(`[PaperQuay] Failed to clean MinerU cache for deleted paper ${targetPaperId}.`, error);
        });
      }
    },
  };

  return commands;
}

module.exports = { createLibraryCommands };
