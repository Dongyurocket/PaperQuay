const path = require('node:path');
const { cleanString } = require('./utils.cjs');
const { comparablePath, isWithinRoot } = require('../shared/pathUtils.cjs');
const { canonicalizeExistingAncestor, hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
const {
  downloadZoteroAttachmentPdf,
  listZoteroLibraryItems,
  lookupZoteroKey,
} = require('./zoteroApi.cjs');
const {
  candidateLocalZoteroDirs,
  detectLocalZoteroDataDir,
  listLocalCollections,
  listLocalLibraryItems,
  listLocalCollectionItems,
  listRelatedNotes,
  loadLocalSyncSnapshot,
} = require('./zoteroLocal.cjs');

function canonicalizePath(targetPath) {
  return canonicalizeExistingAncestor(path.resolve(targetPath));
}

/**
 * 收集所有禁止作为 Zotero 数据目录或 prefs.js 来源的可写根：
 * 包括应用数据/缓存目录、文库/译版/笔记 Vault 目录，以及 `pathPolicy.writeRoots()` 的全部项。
 *
 * @param {{
 *   appPaths?: Record<string, any>;
 *   pathPolicy?: Record<string, any>;
 *   store?: Record<string, any>;
 * }} [options]
 */
function collectForbiddenZoteroWritableRoots(options = {}) {
  const { appPaths, pathPolicy, store } = options;
  const roots = [];
  const seen = new Set();
  const addRoot = (candidate) => {
    const cleaned = cleanString(candidate);
    if (!cleaned || isUncPath(cleaned) || hasUnsafePathSyntax(cleaned)) return;
    for (const variant of [path.resolve(cleaned), canonicalizePath(cleaned)]) {
      const key = comparablePath(variant);
      if (seen.has(key)) continue;
      seen.add(key);
      roots.push(variant);
    }
  };

  const dataDir = cleanString(appPaths?.dataDir);
  let settings = {};
  try {
    settings = typeof store?.loadSettings === 'function' ? (store.loadSettings() ?? {}) : {};
  } catch {
    settings = {};
  }

  for (const candidate of [
    dataDir,
    appPaths?.mineruCacheDir,
    appPaths?.remotePdfDownloadDir,
    appPaths?.parseEditsDir,
    settings.storageDir,
    settings.translatedPdfDir,
    settings.notesVaultDir,
    dataDir ? path.join(dataDir, 'paperquay-data') : '',
  ]) {
    addRoot(candidate);
  }

  if (typeof pathPolicy?.writeRoots === 'function') {
    for (const writeRoot of pathPolicy.writeRoots()) {
      addRoot(writeRoot);
    }
  }

  return roots;
}

/**
 * 校验 Zotero 本地数据目录：
 * - 拒绝 UNC / 设备路径 / ADS（在任何 fs 访问之前拦截）
 * - 拒绝落入任何应用可写根（含全部 `pathPolicy.writeRoots()`、`notesVaultDir`、`translatedPdfDir`）
 * - 仅允许空路径（走默认探测/清空）、默认候选目录、经 `zotero_select_local_data_dir` 批准的目录，
 *   或在允许复用存量配置时匹配已持久化的主进程 `appSettings.zoteroLocalDataDir`
 *
 * @param {string} requestedDir
 * @param {{
 *   appPaths?: Record<string, any>;
 *   appSettings?: Record<string, any>;
 *   pathPolicy?: Record<string, any>;
 *   store?: Record<string, any>;
 *   allowCurrentConfigured?: boolean;
 * }} [options]
 */
function assertAuthorizedZoteroDataDir(requestedDir, {
  appPaths,
  appSettings,
  pathPolicy,
  store,
  allowCurrentConfigured = true,
} = {}) {
  const raw = cleanString(requestedDir);
  if (!raw) return '';
  if (isUncPath(raw) || hasUnsafePathSyntax(raw)) {
    throw new Error(`Unsafe Zotero data directory path: ${raw}`);
  }

  const canonical = canonicalizePath(raw);
  const writableRoots = collectForbiddenZoteroWritableRoots({ appPaths, pathPolicy, store });
  if (writableRoots.some((root) => isWithinRoot(canonical, root))) {
    throw new Error(`Zotero data directory is not allowed inside application storage: ${raw}`);
  }

  const canonicalComparable = comparablePath(canonical);
  const isDefaultCandidate = candidateLocalZoteroDirs().some(
    (candidate) => comparablePath(canonicalizePath(candidate)) === canonicalComparable,
  );
  if (isDefaultCandidate) return canonical;

  if (typeof pathPolicy?.isApprovedZoteroDirectory === 'function' && pathPolicy.isApprovedZoteroDirectory(canonical)) {
    return canonical;
  }

  if (allowCurrentConfigured) {
    let configuredDir = '';
    try {
      configuredDir = cleanString(appSettings?.getPublic?.()?.zoteroLocalDataDir);
    } catch {
      configuredDir = '';
    }
    if (
      configuredDir &&
      !isUncPath(configuredDir) &&
      !hasUnsafePathSyntax(configuredDir) &&
      comparablePath(canonicalizePath(configuredDir)) === canonicalComparable
    ) {
      return canonical;
    }
  }

  throw new Error(`Zotero data directory is not authorized: ${raw}`);
}

function createZoteroCommands(context) {
  const { appPaths, appSettings, fileCommands, pathPolicy, store } = context;

  function forbiddenAppWritableRoots() {
    return collectForbiddenZoteroWritableRoots({ appPaths, pathPolicy, store });
  }

  function sanitizeLocalOptions(options) {
    const safeOptions = options && typeof options === 'object' ? { ...options } : {};
    const authorizedDataDir = assertAuthorizedZoteroDataDir(safeOptions.dataDir, {
      appPaths,
      appSettings,
      pathPolicy,
      store,
      allowCurrentConfigured: true,
    });
    safeOptions.dataDir = authorizedDataDir;
    // 主进程强制注入禁用可写根，渲染层不能覆盖或清空。
    safeOptions.forbiddenWritableRoots = forbiddenAppWritableRoots();
    return safeOptions;
  }

  /**
   * Zotero 条目里的 PDF 路径由主进程扫描受权 Zotero 目录得到；
   * 仅登记单个 `.pdf` 文件只读权限，不放行父目录也不开放同目录 `.pdf` 写权限。
   */
  function approveLocalPdfs(items) {
    if (!pathPolicy || !Array.isArray(items)) return items;

    const paths = items
      .map((item) => (typeof item?.localPdfPath === 'string' ? item.localPdfPath : ''))
      .filter(Boolean);
    if (paths.length > 0) {
      if (typeof pathPolicy.approveReadFilesOnly === 'function') {
        pathPolicy.approveReadFilesOnly(paths, { allowedExtensions: ['.pdf'] });
      } else {
        pathPolicy.approveReadPaths(paths);
      }
    }
    return items;
  }

  return {
    zotero_lookup_key({ apiKey }) {
      return lookupZoteroKey(apiKey);
    },

    zotero_list_library_items({ options }) {
      return listZoteroLibraryItems(options ?? {});
    },

    zotero_download_attachment_pdf({ options }) {
      return downloadZoteroAttachmentPdf(options ?? {}, appPaths);
    },

    zotero_detect_local_data_dir() {
      return detectLocalZoteroDataDir();
    },

    async zotero_select_local_data_dir(_args, event) {
      const selected = await fileCommands.select_directory(
        { title: 'Select Zotero data directory', approveRead: false, approveWrite: false },
        event,
      );
      if (selected && typeof pathPolicy?.approveZoteroDirectory === 'function') {
        pathPolicy.approveZoteroDirectory(selected);
      }
      return selected;
    },

    /** @param {{ options?: Record<string, any> }} [args] */
    async zotero_list_local_collections({ options } = {}) {
      return listLocalCollections(sanitizeLocalOptions(options));
    },

    /** @param {{ options?: Record<string, any> }} [args] */
    async zotero_list_local_library_items({ options } = {}) {
      const items = await listLocalLibraryItems(sanitizeLocalOptions(options));
      return approveLocalPdfs(items);
    },

    /** @param {{ options?: Record<string, any> }} [args] */
    async zotero_list_local_collection_items({ options } = {}) {
      const items = await listLocalCollectionItems(sanitizeLocalOptions(options));
      return approveLocalPdfs(items);
    },

    /** @param {{ options?: Record<string, any> }} [args] */
    async zotero_list_related_notes({ options } = {}) {
      return listRelatedNotes(sanitizeLocalOptions(options));
    },

    /** @param {{ options?: Record<string, any> }} [args] */
    async zotero_load_local_sync_snapshot({ options } = {}) {
      const snapshot = await loadLocalSyncSnapshot(sanitizeLocalOptions(options));
      approveLocalPdfs(snapshot.candidates);
      return snapshot;
    },
  };
}

module.exports = {
  assertAuthorizedZoteroDataDir,
  collectForbiddenZoteroWritableRoots,
  createZoteroCommands,
};
