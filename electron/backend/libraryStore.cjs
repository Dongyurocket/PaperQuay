const path = require('node:path');
const { createLibraryDatabaseStore } = require('./libraryDatabaseStore.cjs');
const { normalizeOrcid } = require('./metadataValidation.cjs');
const { normalizeRorId } = require('../../src/shared/authorIdentity.cjs');
const { hashBytes, now } = require('./utils.cjs');
const {
  DEFAULT_ORIGINAL_TEMPLATE,
  createDefaultPdfNamingConfig,
  resolvePdfNamingConfig,
} = require('../shared/pdfNamingEngine.cjs');

const SYSTEM_CATEGORIES = [
  ['system-all', 'All Papers', 'all', 0],
  ['system-recent', 'Recently Imported', 'recent', 1],
  ['system-uncategorized', 'Uncategorized', 'uncategorized', 2],
  ['system-favorites', 'Favorites', 'favorites', 3],
];

function createAppPaths(app) {
  const dataDir = path.join(app.getPath('userData'), 'PaperQuay');

  return {
    dataDir,
    configPath: path.join(dataDir, '.settings', 'paperquay.config.json'),
    mineruCacheDir: path.join(dataDir, '.mineru-cache'),
    parseEditsDir: path.join(dataDir, 'parse-edits'),
    remotePdfDownloadDir: path.join(dataDir, '.downloads', 'pdfs'),
    libraryPath: path.join(dataDir, 'paperquay-library.json'),
    libraryDatabasePath: path.join(dataDir, 'paperquay-library.sqlite'),
    notesDatabasePath: path.join(dataDir, 'paperquay-notes.sqlite'),
    ragDatabasePath: path.join(dataDir, 'paperquay-rag.sqlite'),
    screenshotDir: path.join(dataDir, '.screenshots'),
  };
}

function createDefaultLibrary(appPaths) {
  const timestamp = now();

  return {
    version: 1,
    settings: {
      storageDir: path.join(appPaths.dataDir, 'paperquay-data'),
      translatedPdfDir: '',
      zoteroLocalDataDir: '',
      importMode: 'copy',
      autoRenameFiles: true,
      fileNamingRule: DEFAULT_ORIGINAL_TEMPLATE,
      pdfNamingConfig: createDefaultPdfNamingConfig(),
      createCategoryFolders: false,
      folderWatchEnabled: false,
      preserveOriginalPath: true,
      openAlexEnabled: true,
      openAlexApiKey: '',
      openAlexMailto: '',
    },
    categories: SYSTEM_CATEGORIES.map(([id, name, systemKey, sortOrder]) => ({
      id,
      name,
      parentId: null,
      sortOrder,
      isSystem: true,
      systemKey,
      createdAt: timestamp,
      updatedAt: timestamp,
      paperCount: 0,
    })),
    papers: [],
  };
}

function normalizeLibrary(raw, appPaths) {
  const defaults = createDefaultLibrary(appPaths);
  const rawObject = raw && typeof raw === 'object' ? raw : {};
  const { ragIndexes: _legacyRagIndexes, ...rawLibrary } = rawObject;
  const { backupEnabled: _legacyBackupEnabled, ...rawSettings } = rawLibrary.settings ?? {};
  const mergedSettings = { ...defaults.settings, ...rawSettings };
  const resolvedNamingConfig = resolvePdfNamingConfig(rawSettings);
  mergedSettings.pdfNamingConfig = resolvedNamingConfig;
  mergedSettings.fileNamingRule = resolvedNamingConfig.originalTemplate;
  const library = {
    ...defaults,
    ...rawLibrary,
    settings: mergedSettings,
    categories: Array.isArray(rawLibrary.categories) ? rawLibrary.categories : defaults.categories,
    papers: Array.isArray(rawLibrary.papers) ? rawLibrary.papers : [],
  };
  const existingIds = new Set(library.categories.map((category) => category.id));

  for (const category of defaults.categories) {
    if (!existingIds.has(category.id)) {
      library.categories.push(category);
    }
  }

  return library;
}

function createLibraryStore(appPaths) {
  return createLibraryDatabaseStore(appPaths, { normalizeLibrary });
}

function categoryCounts(library) {
  const papers = library.papers;
  const counts = new Map();
  counts.set('all', papers.length);
  counts.set('recent', Math.min(30, papers.length));
  counts.set('uncategorized', papers.filter((paper) => paper.categoryIds.length === 0).length);
  counts.set('favorites', papers.filter((paper) => paper.isFavorite).length);

  // 一次遍历预计算：每篇文献沿父链向上累计一次，避免「每个分类重建后代集
  // 再扫描全库」的 O(分类² × 文献) 写法。seen 防止同一篇文献经由多个子分类
  // 重复计入同一祖先。
  const parentById = new Map();
  for (const category of library.categories) {
    if (!category.isSystem) parentById.set(category.id, category.parentId ?? null);
  }
  const countsById = new Map();
  for (const paper of papers) {
    const seen = new Set();
    for (const categoryId of paper.categoryIds ?? []) {
      let cursor = categoryId;
      let guard = 0;
      while (cursor && guard < 1000 && !seen.has(cursor)) {
        seen.add(cursor);
        countsById.set(cursor, (countsById.get(cursor) ?? 0) + 1);
        cursor = parentById.get(cursor) ?? null;
        guard += 1;
      }
    }
  }
  for (const categoryId of parentById.keys()) {
    counts.set(categoryId, countsById.get(categoryId) ?? 0);
  }

  return counts;
}

function attachCategoryCounts(library) {
  const counts = categoryCounts(library);

  return library.categories
    .map((category) => ({
      ...category,
      paperCount: category.isSystem ? counts.get(category.systemKey) ?? 0 : counts.get(category.id) ?? 0,
    }))
    .sort((left, right) =>
      Number(right.isSystem) - Number(left.isSystem) ||
      Number(Boolean(left.parentId)) - Number(Boolean(right.parentId)) ||
      left.sortOrder - right.sortOrder ||
      left.name.localeCompare(right.name),
    );
}

function normalizeAuthor(input, sortOrder) {
  const raw = typeof input === 'string' ? { name: input } : (input || {});
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const rawOrcid = typeof raw.orcid === 'string' ? raw.orcid.trim() : '';
  const rorId = normalizeRorId(raw.rorId ?? raw.ror_id);
  return {
    id: typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : `auth_${hashBytes(Buffer.from(name)).slice(0, 12)}`,
    name,
    givenName: typeof raw.givenName === 'string' && raw.givenName.trim() ? raw.givenName.trim() : null,
    familyName: typeof raw.familyName === 'string' && raw.familyName.trim() ? raw.familyName.trim() : null,
    affiliation: typeof raw.affiliation === 'string' && raw.affiliation.trim() ? raw.affiliation.trim() : null,
    ...(rorId ? { rorId } : {}),
    orcid: rawOrcid ? normalizeOrcid(rawOrcid) : null,
    sortOrder,
  };
}

function normalizeTag(name) {
  return {
    id: `tag_${hashBytes(Buffer.from(name.toLowerCase())).slice(0, 12)}`,
    name,
    color: null,
  };
}

function paperMatches(paper, request, library) {
  if (request?.categoryId) {
    const category = library.categories.find(
      (item) => item.id === request.categoryId || (item.isSystem && item.systemKey === request.categoryId),
    );

    if (category?.systemKey === 'recent') {
      const recentIds = new Set(
        library.papers
          .slice()
          .sort((left, right) => right.importedAt - left.importedAt || left.title.localeCompare(right.title))
          .slice(0, 30)
          .map((item) => item.id),
      );
      if (!recentIds.has(paper.id)) return false;
    } else if (category?.systemKey === 'uncategorized') {
      if (paper.categoryIds.length > 0) return false;
    } else if (category?.systemKey === 'favorites') {
      if (!paper.isFavorite) return false;
    } else if (!category?.systemKey) {
      const allowed = new Set([request.categoryId]);
      let changed = true;

      while (changed) {
        changed = false;
        for (const item of library.categories) {
          if (item.parentId && allowed.has(item.parentId) && !allowed.has(item.id)) {
            allowed.add(item.id);
            changed = true;
          }
        }
      }

      if (!paper.categoryIds.some((id) => allowed.has(id))) return false;
    }
  }

  if (request?.ragEnabled === true && paper.ragEnabled === false) return false;
  if (request?.ragEnabled === false && paper.ragEnabled !== false) return false;

  if (request?.tagId && !paper.tags.some((tag) => tag.id === request.tagId)) return false;

  if (typeof request?.favorite === 'boolean' && Boolean(paper.isFavorite) !== request.favorite) return false;
  if (Array.isArray(request?.tagIds) && request.tagIds.length) {
    const paperTagIds = new Set((paper.tags || []).map((tag) => tag.id));
    const matched = request.tagMatchMode === 'all'
      ? request.tagIds.every((id) => paperTagIds.has(id))
      : request.tagIds.some((id) => paperTagIds.has(id));
    if (!matched) return false;
  }
  if (Array.isArray(request?.excludeTagIds) && request.excludeTagIds.length) {
    if ((paper.tags || []).some((tag) => request.excludeTagIds.includes(tag.id))) return false;
  }
  if (Array.isArray(request?.tiers) && request.tiers.length) {
    const value = typeof paper.tier === 'string' && paper.tier.trim() ? paper.tier.trim() : 'unassigned';
    if (!request.tiers.includes(value)) return false;
  }
  if (Array.isArray(request?.itemTypes) && request.itemTypes.length && !request.itemTypes.includes(paper.itemType)) return false;
  if (Array.isArray(request?.paperIds) && !request.paperIds.includes(paper.id)) return false;
  if (Number.isInteger(request?.yearFrom) || Number.isInteger(request?.yearTo)) {
    if (!/^\d{4}$/.test(paper.year || '')) return false;
    const year = Number(paper.year);
    if (Number.isInteger(request.yearFrom) && year < request.yearFrom) return false;
    if (Number.isInteger(request.yearTo) && year > request.yearTo) return false;
  }
  const progress = Number(paper.readingProgress) || 0;
  const status = progress >= 1 ? 'finished' : (paper.lastReadAt != null || progress > 0) ? 'reading' : 'unread';
  if (['unread', 'reading', 'finished'].includes(request?.readStatus) && request.readStatus !== status) return false;
  if (Number.isFinite(request?.readAfter) && (paper.lastReadAt == null || paper.lastReadAt < request.readAfter)) return false;
  /** @type {Array<[string, (a: any) => boolean]>} */
  const attachmentChecks = [
    ['hasPdf', (a) => a.kind === 'pdf' && !a.missing],
    ['hasTranslatedPdf', (a) => a.kind === 'translated-pdf' && !a.missing],
    ['missingFile', (a) => Boolean(a.missing)],
  ];
  for (const [field, predicate] of attachmentChecks) {
    if (typeof request?.[field] === 'boolean' && (paper.attachments || []).some(predicate) !== request[field]) return false;
  }
  if (typeof request?.hasSummary === 'boolean' && Boolean(paper.aiSummary?.trim()) !== request.hasSummary) return false;
  if (typeof request?.source === 'string' && request.source.trim() && paper.source !== request.source.trim()) return false;

  const search = typeof request?.search === 'string' ? request.search.trim().toLowerCase() : '';
  if (!search) return true;

  const haystack = [
    paper.title,
    paper.titleZh,
    paper.year,
    paper.publication,
    paper.doi,
    paper.abstractText,
    paper.keywords.join(' '),
    paper.authors.map((author) => author.name).join(' '),
    paper.tags.map((tag) => tag.name).join(' '),
  ]
    .filter(Boolean)
    .join('\n')
    .toLowerCase();

  return haystack.includes(search);
}

function sortPapers(papers, request = {}) {
  const direction = request.sortDirection === 'asc' ? 1 : -1;
  const sortBy = request.sortBy || 'manual';
  const getValue = (paper) => {
    if (sortBy === 'title') return paper.title.toLowerCase();
    if (sortBy === 'year') return paper.year ?? '';
    if (sortBy === 'author') return paper.authors[0]?.name?.toLowerCase() ?? '';
    if (sortBy === 'updatedAt') return paper.updatedAt;
    if (sortBy === 'lastReadAt') return paper.lastReadAt ?? 0;
    if (sortBy === 'importedAt') return paper.importedAt;
    return paper.sortOrder;
  };

  return papers.slice().sort((left, right) => {
    if (sortBy === 'lastReadAt') {
      const unreadOrder = Number(left.lastReadAt == null) - Number(right.lastReadAt == null);
      if (unreadOrder !== 0) return unreadOrder;
    }
    const leftValue = getValue(left);
    const rightValue = getValue(right);
    if (leftValue < rightValue) return sortBy === 'manual' ? -1 : -1 * direction;
    if (leftValue > rightValue) return sortBy === 'manual' ? 1 : 1 * direction;
    return left.title.localeCompare(right.title);
  });
}

module.exports = {
  attachCategoryCounts,
  createAppPaths,
  createLibraryStore,
  normalizeAuthor,
  normalizeLibrary,
  normalizeTag,
  paperMatches,
  sortPapers,
};
