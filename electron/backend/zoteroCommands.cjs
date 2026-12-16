const fs = require('node:fs');
const path = require('node:path');
const { cleanString } = require('./utils.cjs');
const { comparablePath, isWithinRoot } = require('../shared/pathUtils.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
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
} = require('./zoteroLocal.cjs');

function canonicalizePath(targetPath) {
  const absolute = path.resolve(targetPath);
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(absolute) : fs.realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function createZoteroCommands(context) {
  const { appPaths, appSettings, fileCommands, pathPolicy, store } = context;

  function forbiddenAppWritableRoots() {
    const roots = [];
    const dataDir = cleanString(appPaths?.dataDir);
    const settings = typeof store?.loadSettings === 'function' ? (store.loadSettings() ?? {}) : {};
    const candidates = [
      dataDir,
      appPaths?.mineruCacheDir,
      appPaths?.remotePdfDownloadDir,
      appPaths?.parseEditsDir,
      settings.storageDir,
      dataDir ? path.join(dataDir, 'paperquay-data') : '',
    ];
    for (const candidate of candidates) {
      const cleaned = cleanString(candidate);
      if (!cleaned) continue;
      roots.push(path.resolve(cleaned));
      const canonical = canonicalizePath(cleaned);
      if (!roots.includes(canonical)) roots.push(canonical);
    }
    return roots;
  }

  /**
   * 校验渲染层传入的 Zotero 本地数据目录：
   * - 拒绝 UNC / 设备路径 / ADS（在任何 fs 访问之前拦截）
   * - 拒绝落入渲染层可写的应用数据/缓存/文库目录内
   * - 仅允许未指定（走默认探测）、默认候选目录、已持久化的主进程 `appSettings.zoteroLocalDataDir`、
   *   或经 `zotero_select_local_data_dir` 对话框确认的 `approvedZoteroDirs`
   */
  function assertAuthorizedZoteroDataDir(requestedDir) {
    const raw = cleanString(requestedDir);
    if (!raw) return '';
    if (isUncPath(raw) || hasUnsafePathSyntax(raw)) {
      throw new Error(`Unsafe Zotero data directory path: ${raw}`);
    }

    const canonical = canonicalizePath(raw);
    const writableRoots = forbiddenAppWritableRoots();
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

    throw new Error(`Zotero data directory is not authorized: ${raw}`);
  }

  function sanitizeLocalOptions(options) {
    const safeOptions = options && typeof options === 'object' ? { ...options } : {};
    const authorizedDataDir = assertAuthorizedZoteroDataDir(safeOptions.dataDir);
    safeOptions.dataDir = authorizedDataDir;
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
  };
}

module.exports = { createZoteroCommands };
