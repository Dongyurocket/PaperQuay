'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { id, now, safeFileName, fileNameFromPath, hashBytes, isPdf } = require('../../backend/utils.cjs');
const { citationKeyFromZoteroExtra, cleanString } = require('./shared.cjs');

/** @returns {any} */
function loadLibraryDomain() {
  return require('../../shared/libraryDomain.cjs');
}

/** @returns {any} */
function loadZoteroDomain() {
  return require('../../shared/zoteroDomain.cjs');
}

/**
 * @param {any} service
 * @param {{ dataDir?: string }} [options]
 */
async function zoteroListCollections(service, { dataDir = '' } = {}) {
  const collections = await service.zotero.listLocalCollections({ dataDir });
  return {
    collections,
    total: collections.length,
    dataDir: dataDir || (await service.zotero.detectLocalZoteroDataDir()),
  };
}

/**
 * @param {any} service
 * @param {{ dataDir?: string; query?: string; collectionKey?: string; limit?: number }} [options]
 */
async function zoteroSearchItems(service, { dataDir = '', query = '', collectionKey = '', limit = 50 } = {}) {
  const items = await service.zotero.searchLocalLibraryItems({
    dataDir,
    query,
    collectionKey,
    limit,
  });
  return {
    items: items.map((/** @type {any} */ item) => ({
      itemKey: item.itemKey,
      title: item.title,
      creators: item.creators,
      authors: item.authors,
      year: item.year,
      doi: item.doi || null,
      publication: item.publication || null,
      abstractNote: item.abstractNote || null,
      itemType: item.itemType,
      language: item.language || null,
      citationKey: citationKeyFromZoteroExtra(item.extra),
      extra: item.extra || null,
      hasLocalPdf: Boolean(item.localPdfPath && fs.existsSync(item.localPdfPath)),
      localPdfPath: item.localPdfPath || null,
      attachmentFilename: item.attachmentFilename || null,
    })),
    total: items.length,
    query: cleanString(query),
    collectionKey: cleanString(collectionKey) || null,
  };
}

/**
 * @param {any} service
 * @param {{ dataDir?: string; itemKeys?: string[]; collectionKey?: string }} [options]
 */
async function zoteroPreviewSync(service, { dataDir = '', itemKeys = [], collectionKey = '' } = {}) {
  const targetKeys = Array.isArray(itemKeys) ? itemKeys.map(cleanString).filter(Boolean) : [];
  const targetCollection = cleanString(collectionKey);

  /** @type {Array<Record<string, any>>} */
  let candidates = [];
  if (targetKeys.length > 0) {
    candidates = await service.zotero.getLocalItemsByKeys({ dataDir, itemKeys: targetKeys });
  } else if (targetCollection) {
    candidates = await service.zotero.listLocalCollectionItems({ dataDir, collectionKey: targetCollection });
  } else {
    candidates = await service.zotero.listLocalLibraryItems({ dataDir, limit: 100 });
  }

  const db = service.getLibraryDb();
  const existingDois = new Set();
  const existingTitles = new Set();
  const existingHashes = new Set();

  if (db) {
    try {
      const rows = db.prepare(`
        SELECT p.id, p.title, p.doi, a.content_hash AS contentHash
        FROM papers p
        LEFT JOIN attachments a ON a.paper_id = p.id
      `).all();

      for (const row of rows) {
        if (row.doi) existingDois.add(cleanString(row.doi).toLowerCase());
        if (row.title) existingTitles.add(cleanString(row.title).toLowerCase());
        if (row.contentHash) existingHashes.add(row.contentHash);
      }
    } finally {
      db.close();
    }
  }

  /** @type {Array<Record<string, any>>} */
  const ready = [];
  /** @type {Array<Record<string, any>>} */
  const alreadyExists = [];
  /** @type {Array<Record<string, any>>} */
  const missingPdf = [];

  for (const item of candidates) {
    if (!item.localPdfPath || !fs.existsSync(item.localPdfPath)) {
      missingPdf.push({
        itemKey: item.itemKey,
        title: item.title,
        year: item.year,
        creators: item.creators,
        language: item.language || null,
        citationKey: citationKeyFromZoteroExtra(item.extra),
        reason: 'Zotero 中无本地 PDF 附件或文件已丢失',
      });
      continue;
    }

    let isDuplicate = false;
    let duplicateReason = '';

    if (item.doi && existingDois.has(cleanString(item.doi).toLowerCase())) {
      isDuplicate = true;
      duplicateReason = `DOI 重复 (${item.doi})`;
    } else if (item.title && existingTitles.has(cleanString(item.title).toLowerCase())) {
      isDuplicate = true;
      duplicateReason = `标题重复 (${item.title})`;
    } else {
      try {
        const bytes = fs.readFileSync(item.localPdfPath);
        const hash = hashBytes(bytes);
        if (existingHashes.has(hash)) {
          isDuplicate = true;
          duplicateReason = 'PDF 文件内容 Hash 重复';
        }
      } catch {}
    }

    if (isDuplicate) {
      alreadyExists.push({
        itemKey: item.itemKey,
        title: item.title,
        year: item.year,
        creators: item.creators,
        doi: item.doi || null,
        language: item.language || null,
        citationKey: citationKeyFromZoteroExtra(item.extra),
        reason: duplicateReason,
      });
    } else {
      ready.push({
        itemKey: item.itemKey,
        title: item.title,
        year: item.year,
        creators: item.creators,
        doi: item.doi || null,
        publication: item.publication || null,
        language: item.language || null,
        citationKey: citationKeyFromZoteroExtra(item.extra),
        hasLocalPdf: true,
        localPdfPath: item.localPdfPath,
        attachmentFilename: item.attachmentFilename || null,
      });
    }
  }

  return {
    summary: {
      total: candidates.length,
      readyCount: ready.length,
      alreadyExistsCount: alreadyExists.length,
      missingPdfCount: missingPdf.length,
    },
    ready,
    alreadyExists,
    missingPdf,
  };
}

/**
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
async function paperquaySyncFromZotero(service, {
  dataDir = '',
  itemKeys = [],
  collectionKey = '',
  targetCategoryId = '',
  createCollectionCategory = true,
  ragEnabled,
  allowWhileAppRunning = false,
} = {}) {
  if (ragEnabled !== undefined && typeof ragEnabled !== 'boolean') {
    throw new Error('ragEnabled must be a boolean when provided');
  }
  const guard = service.assertWritable(allowWhileAppRunning);
  const targetKeys = Array.isArray(itemKeys) ? itemKeys.map(cleanString).filter(Boolean) : [];
  const targetCollection = cleanString(collectionKey);

  const wantedCategoryId = cleanString(targetCategoryId);
  const needCollections = !wantedCategoryId && createCollectionCategory !== false;

  /** @type {Array<Record<string, any>>} */
  let candidates = [];
  /** @type {Array<Record<string, any>>} */
  let collections = [];
  /** @type {Map<string, string[]>} */
  const collectionKeysByIdentity = new Map();
  let usedSingleSnapshot = false;

  if (targetKeys.length === 0 && !targetCollection) {
    throw new Error('Must provide either itemKeys or collectionKey to sync');
  }

  if (typeof service.zotero?.loadLocalSyncSnapshot === 'function') {
    const syncBundle = await service.zotero.loadLocalSyncSnapshot({
      dataDir,
      itemKeys: targetKeys,
      collectionKey: targetCollection,
      includeCollections: needCollections,
    });
    candidates = Array.isArray(syncBundle?.candidates) ? syncBundle.candidates : [];
    collections = Array.isArray(syncBundle?.collections) ? syncBundle.collections : [];
    const byKey = syncBundle?.collectionKeysByItemKey && typeof syncBundle.collectionKeysByItemKey === 'object'
      ? syncBundle.collectionKeysByItemKey
      : {};
    const { zoteroItemIdentity } = loadZoteroDomain();
    for (const item of candidates) {
      const identity = zoteroItemIdentity(item);
      if (!identity) continue;
      const merged = [
        ...(Array.isArray(byKey[item.attachmentKey]) ? byKey[item.attachmentKey] : []),
        ...(Array.isArray(byKey[item.itemKey]) ? byKey[item.itemKey] : []),
      ];
      if (merged.length > 0) {
        collectionKeysByIdentity.set(identity, [...new Set(merged)]);
      }
    }
    usedSingleSnapshot = true;
  } else if (targetKeys.length > 0) {
    candidates = await service.zotero.getLocalItemsByKeys({ dataDir, itemKeys: targetKeys });
  } else {
    candidates = await service.zotero.listLocalCollectionItems({ dataDir, collectionKey: targetCollection });
  }

  if (candidates.length === 0) {
    return {
      summary: {
        totalRequested: 0,
        importedCount: 0,
        duplicateCount: 0,
        missingPdfCount: 0,
        failedCount: 0,
      },
      importedPapers: [],
      duplicates: [],
      missingPdfs: [],
      errors: [],
      ...(guard.warning ? { warning: guard.warning } : {}),
    };
  }

  const {
    buildImportedAttachmentFileName,
    buildImportedPaperRecord,
    findDuplicatePaper,
  } = loadLibraryDomain();
  const {
    buildZoteroItemMetadata,
    zoteroItemIdentity,
    buildZoteroImportPlan,
    zoteroCategoryPathKey,
  } = loadZoteroDomain();

  const store = service.getLibraryStore();
  const snapshot = store.load();
  const settings = snapshot.settings || {};
  const storageDir = settings.storageDir || path.join(service.appPaths.dataDir, 'paperquay-data');
  fs.mkdirSync(storageDir, { recursive: true });

  if (wantedCategoryId) {
    const target = snapshot.categories.find((/** @type {any} */ item) => item.id === wantedCategoryId);
    if (!target) throw new Error(`Category does not exist: ${wantedCategoryId}`);
    if (target.isSystem) throw new Error(`系统分类不能作为同步目标分类: ${target.name}`);
  }

  if (!usedSingleSnapshot && needCollections) {
    collections = await service.zotero.listLocalCollections({ dataDir });
    if (targetCollection) {
      for (const item of candidates) {
        collectionKeysByIdentity.set(zoteroItemIdentity(item), [targetCollection]);
      }
    } else if (typeof service.zotero?.listCollectionKeysByItemKeys === 'function') {
      const lookupKeys = candidates.flatMap((item) => [item.itemKey, item.attachmentKey].filter(Boolean));
      const byKey = await service.zotero.listCollectionKeysByItemKeys({ dataDir }, lookupKeys);
      for (const item of candidates) {
        const identity = zoteroItemIdentity(item);
        if (!identity) continue;
        const merged = [
          ...(Array.isArray(byKey?.[item.attachmentKey]) ? byKey[item.attachmentKey] : []),
          ...(Array.isArray(byKey?.[item.itemKey]) ? byKey[item.itemKey] : []),
        ];
        if (merged.length > 0) collectionKeysByIdentity.set(identity, [...new Set(merged)]);
      }
    } else {
      for (const collection of collections) {
        const items = await service.zotero.listLocalCollectionItems({
          dataDir,
          collectionKey: collection.collectionKey,
        });
        for (const item of items) {
          const identity = zoteroItemIdentity(item);
          if (!identity) continue;
          const keys = collectionKeysByIdentity.get(identity) ?? [];
          if (!keys.includes(collection.collectionKey)) keys.push(collection.collectionKey);
          collectionKeysByIdentity.set(identity, keys);
        }
      }
    }
  }

  /** @type {Array<Record<string, any>>} */
  const candidatesWithMembership = candidates.map((item) => ({
    ...item,
    collectionKeys: collectionKeysByIdentity.get(zoteroItemIdentity(item)) ?? [],
  }));

  /** @type {Map<string, string>} */
  const categoryIdByCollectionKey = new Map();
  /** @type {Map<string, string>} */
  const categoryIdByPath = new Map();
  /** @type {string | null} */
  let unfiledCategoryId = null;

  if (!wantedCategoryId && createCollectionCategory !== false) {
    const plan = buildZoteroImportPlan({
      collections,
      items: candidatesWithMembership,
      existingCategories: snapshot.categories,
    });
    for (const [colKey, catId] of Object.entries(plan.categoryIdByCollectionKey)) {
      if (catId) categoryIdByCollectionKey.set(colKey, /** @type {string} */ (catId));
    }
    for (const [pathKey, catId] of Object.entries(plan.existingCategoryIdByPath)) {
      categoryIdByPath.set(pathKey, /** @type {string} */ (catId));
    }

    for (const entry of plan.categoriesToCreate) {
      const parentPathKey = zoteroCategoryPathKey(entry.parentPath);
      const parentId = entry.parentPath.length > 0 ? categoryIdByPath.get(parentPathKey) : null;
      if (entry.parentPath.length > 0 && !parentId) {
        throw new Error(`Zotero category parent does not exist: ${entry.parentPath.join(' / ')}`);
      }
      const existing = snapshot.categories.find((/** @type {any} */ category) => (
        !category.isSystem
        && (category.parentId ?? null) === (parentId ?? null)
        && category.name.trim().toLowerCase() === entry.name.trim().toLowerCase()
      ));
      const parentCategory = parentId
        ? snapshot.categories.find((/** @type {any} */ item) => item.id === parentId) ?? null
        : null;
      const category = existing ?? store.saveCategory({
        id: id('cat'),
        name: entry.name,
        parentId,
        sortOrder: snapshot.categories.filter((/** @type {any} */ item) => (item.parentId ?? null) === (parentId ?? null)).length,
        isSystem: false,
        systemKey: null,
        defaultRagEnabled: parentCategory ? parentCategory.defaultRagEnabled !== false : true,
        createdAt: now(),
        updatedAt: now(),
      });
      if (!existing) snapshot.categories.push(category);
      const pathKey = zoteroCategoryPathKey([...entry.parentPath, entry.name]);
      categoryIdByPath.set(pathKey, category.id);
      if (entry.collectionKey) categoryIdByCollectionKey.set(entry.collectionKey, category.id);
    }

    if (plan.unfiledCategory) {
      unfiledCategoryId = plan.unfiledCategory.existingCategoryId
        ?? categoryIdByPath.get(zoteroCategoryPathKey([plan.unfiledCategory.name]))
        ?? null;
    }

    for (const collection of collections) {
      if (categoryIdByCollectionKey.has(collection.collectionKey)) continue;
      const colPath = plan.categoryPathByCollectionKey[collection.collectionKey];
      const catId = colPath ? categoryIdByPath.get(zoteroCategoryPathKey(colPath)) : null;
      if (catId) categoryIdByCollectionKey.set(collection.collectionKey, catId);
    }
  }

  const resolvedCategoryId = wantedCategoryId
    || (targetCollection ? categoryIdByCollectionKey.get(targetCollection) ?? null : null);

  /** @param {Record<string, any>} item */
  const categoryIdsForItem = (item) => {
    if (wantedCategoryId) return [wantedCategoryId];
    const keys = Array.isArray(item.collectionKeys) ? item.collectionKeys : [];
    const ids = keys
      .map((/** @type {string} */ colKey) => categoryIdByCollectionKey.get(colKey))
      .filter(Boolean);
    if (ids.length > 0) return [...new Set(ids)];
    return unfiledCategoryId ? [unfiledCategoryId] : [];
  };

  const papers = [...snapshot.papers];
  /** @type {Array<Record<string, any>>} */
  const importedPapers = [];
  /** @type {Array<Record<string, any>>} */
  const duplicates = [];
  /** @type {Array<Record<string, any>>} */
  const missingPdfs = [];
  /** @type {Array<Record<string, any>>} */
  const errors = [];
  let assignmentsChanged = false;

  for (const item of candidatesWithMembership) {
    if (!item.localPdfPath || !fs.existsSync(item.localPdfPath)) {
      missingPdfs.push({
        itemKey: item.itemKey,
        title: item.title,
        reason: '本地无 PDF 附件',
      });
      continue;
    }

    /** @type {string | null} */
    let storedPath = null;
    try {
      const sourcePath = item.localPdfPath;
      if (!isPdf(sourcePath)) {
        missingPdfs.push({ itemKey: item.itemKey, title: item.title, reason: '附件非 PDF 文件' });
        continue;
      }

      const bytes = fs.readFileSync(sourcePath);
      const contentHash = hashBytes(bytes);
      const metadata = buildZoteroItemMetadata(item);
      const categoryIds = categoryIdsForItem(item);
      const duplicate = findDuplicatePaper({
        papers,
        contentHash,
        doi: metadata.doi,
        title: metadata.title,
      });

      if (duplicate) {
        /** @type {string[]} */
        let addedCategoryIds = [];
        if (categoryIds.length > 0) {
          const updatedPaper = store.applyPaperChange({
            paperId: duplicate.paper.id,
            requireVersion: false,
            /** @param {any} current */
            change(current) {
              const existingIds = Array.isArray(current.categoryIds) ? current.categoryIds : [];
              addedCategoryIds = categoryIds.filter((catId) => !existingIds.includes(catId));
              if (addedCategoryIds.length === 0) return false;
              current.categoryIds = [...existingIds, ...addedCategoryIds];
            },
          });
          duplicate.paper.categoryIds = updatedPaper.categoryIds;
          duplicate.paper.updatedAt = updatedPaper.updatedAt;
          if (addedCategoryIds.length > 0) {
            assignmentsChanged = true;
          }
        }
        duplicates.push({
          itemKey: item.itemKey,
          title: item.title,
          existingPaperId: duplicate.paper.id,
          reason: '文献已在文库中存在',
          ...(addedCategoryIds.length > 0 ? { assignedCategoryIds: addedCategoryIds } : {}),
        });
        continue;
      }

      const paperId = id('paper');
      const attachmentId = id('att');
      const originalFileName = safeFileName(item.attachmentFilename || fileNameFromPath(sourcePath));
      const storedName = buildImportedAttachmentFileName({
        settings,
        paperId,
        attachmentId,
        fileName: originalFileName,
        metadata,
        storageDir,
      });
      storedPath = path.join(storageDir, storedName);
      fs.copyFileSync(sourcePath, storedPath);

      const relativePath = path.relative(storageDir, storedPath);
      const stat = fs.statSync(storedPath);

      const paper = buildImportedPaperRecord({
        paperId,
        attachmentId,
        metadata,
        source: 'zotero',
        sortOrder: Math.min(0, ...papers.map((entry) => entry.sortOrder ?? 0)) - 1,
        categoryIds,
        attachment: {
          originalPath: sourcePath,
          originalFileName,
          storedPath,
          relativePath,
          fileName: storedName,
          fileSize: stat.size,
          contentHash,
        },
      });

      const categoriesById = new Map(snapshot.categories.map((/** @type {any} */ item) => [item.id, item]));
      const assignedCategories = categoryIds
        .map((catId) => categoriesById.get(catId))
        .filter((/** @type {any} */ cat) => Boolean(cat) && !cat.isSystem);
      const initialRagEnabled = typeof ragEnabled === 'boolean'
        ? ragEnabled
        : assignedCategories.length > 0 && assignedCategories.every((/** @type {any} */ cat) => cat.defaultRagEnabled === false)
          ? false
          : true;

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
      importedPapers.push({
        id: paper.id,
        title: paper.title,
        year: paper.year,
        doi: paper.doi,
        zoteroItemKey: item.itemKey,
        categoryId: categoryIds[0] ?? null,
        ragEnabled: initialRagEnabled,
        updatedAt: paper.updatedAt,
      });
    } catch (err) {
      if (storedPath) {
        try {
          fs.rmSync(storedPath, { force: true });
        } catch {}
      }
      errors.push({
        itemKey: item.itemKey,
        title: item.title,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (importedPapers.length > 0 || assignmentsChanged) service.markExternalWrite('library');

  return {
    summary: {
      totalRequested: candidates.length,
      importedCount: importedPapers.length,
      duplicateCount: duplicates.length,
      missingPdfCount: missingPdfs.length,
      failedCount: errors.length,
    },
    importedPapers,
    duplicates,
    missingPdfs,
    errors,
    categoryId: resolvedCategoryId,
    ...(guard.warning ? { warning: guard.warning } : {}),
  };
}

module.exports = {
  paperquaySyncFromZotero,
  zoteroListCollections,
  zoteroPreviewSync,
  zoteroSearchItems,
};
