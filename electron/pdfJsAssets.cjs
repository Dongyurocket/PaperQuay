const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { getElectronModule } = require('./shared/electronRuntime.cjs');

/** PDF.js 运行时资源目录（paperquay-pdf-assets 协议只服务这三类）。 */
const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'image_decoders'];

/** extraResources 中放置 PDF.js 资源的目录名（resources/pdfjs/<dir>）。 */
const PDFJS_RESOURCES_DIR_NAME = 'pdfjs';

/** 主进程 PDF 元数据预览需要的 legacy 构建文件（D4-13）。 */
const PDFJS_LEGACY_REQUIRED_FILES = [
  path.join('legacy', 'build', 'pdf.mjs'),
  path.join('legacy', 'build', 'pdf.worker.mjs'),
];

/** 每个目录至少要有的代表文件，避免只复制到空目录或部分文件。 */
const PDFJS_REQUIRED_FILES = {
  cmaps: ['Adobe-Japan1-0.bcmap', 'UniGB-UCS2-H.bcmap'],
  standard_fonts: ['FoxitFixed.pfb', 'FoxitSerif.pfb'],
  image_decoders: ['pdf.image_decoders.mjs'],
};

/** 主进程/无头运行时按优先级探测的 PDF.js 模块相对路径。 */
const PDFJS_MODULE_RELATIVE_CANDIDATES = Object.freeze([
  path.join('legacy', 'build', 'pdf.mjs'),
  path.join('build', 'pdf.mjs'),
  'pdf.mjs',
]);

/** 避免 esbuild 静态内联 pdf.mjs 的动态包名。 */
const PDFJS_DEV_MODULE_SPECIFIER = ['pdfjs-dist', 'legacy', 'build', 'pdf.mjs'].join('/');

/**
 * 开发态从 node_modules/pdfjs-dist 读取；安装版从 resources/pdfjs 读取
 * （pdfjs-dist 是 devDependency，不会进入 asar，必须由 extraResources 复制）。
 */
function resolvePdfJsAssetRoot({ isPackaged, resourcesPath, appDir }) {
  return isPackaged
    ? path.join(resourcesPath, PDFJS_RESOURCES_DIR_NAME)
    : path.join(appDir, '..', 'node_modules', 'pdfjs-dist');
}

/** @param {string} candidate */
function defaultIsExistingFile(candidate) {
  try {
    return fsSync.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** @param {string} candidate */
function defaultIsExistingDir(candidate) {
  try {
    return fsSync.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {string} root
 * @param {(candidate: string) => boolean} isExistingFile
 * @returns {string | null}
 */
function findPdfJsModuleInRoot(root, isExistingFile) {
  for (const relativePath of PDFJS_MODULE_RELATIVE_CANDIDATES) {
    const candidate = path.join(root, relativePath);
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * @param {string} root
 * @param {string} dirName
 * @param {(candidate: string) => boolean} isExistingDir
 * @returns {string | null}
 */
function resolveOptionalSubDir(root, dirName, isExistingDir) {
  const candidate = path.join(root, dirName);
  return isExistingDir(candidate) ? candidate : null;
}

/**
 * 格式化给 pdfjs `getDocument({ cMapUrl, standardFontDataUrl })` 使用的目录路径（带尾部分隔符）。
 * @param {string | null | undefined} dirPath
 * @returns {string | undefined}
 */
function formatPdfJsAssetDirUrl(dirPath) {
  if (!dirPath) return undefined;
  return dirPath.endsWith(path.sep) ? dirPath : `${dirPath}${path.sep}`;
}

/**
 * 统一解析 PDF.js 运行时模块与资产目录（支持 Electron 主进程、ELECTRON_RUN_AS_NODE=1
 * 打包态 MCP/CLI、Linux AppImage 外置 mcp-runtime 与开发态 node_modules）。
 *
 * 探测优先级：
 *   1. `PAPERQUAY_PDFJS_ROOT` 环境变量
 *   2. `isPackaged && resourcesPath` (`<resourcesPath>/pdfjs`)
 *   3. 打包态纯 Node/MCP 兄弟目录（`baseDir/../pdfjs`、`__dirname/../pdfjs`、
 *      `baseDir/pdfjs`、`__dirname/pdfjs`、`<dataDir>/mcp-runtime/pdfjs` 以及
 *      纯 Node Electron 进程可见的 `<resourcesPath>/pdfjs`）
 *   4. 开发态 `node_modules/pdfjs-dist`
 *
 * @param {{
 *   env?: Record<string, string | undefined>;
 *   isPackaged?: boolean;
 *   resourcesPath?: string | null;
 *   appDir?: string | null;
 *   baseDir?: string | null;
 *   dataDir?: string | null;
 *   disableDevFallback?: boolean;
 *   existsFile?: (candidate: string) => boolean;
 *   existsDir?: (candidate: string) => boolean;
 * }} [options]
 * @returns {{
 *   pdfModulePath: string | null;
 *   cmapsDir: string | null;
 *   standardFontsDir: string | null;
 *   imageDecodersDir: string | null;
 *   assetRoot: string | null;
 *   source: 'env' | 'packaged-resources' | 'packaged-sibling' | 'mcp-runtime' | 'dev-node-modules' | 'unavailable';
 * }}
 */
function resolvePdfJsRuntime(options = {}) {
  const env = options.env ?? process.env;
  const isExistingFile = typeof options.existsFile === 'function'
    ? options.existsFile
    : defaultIsExistingFile;
  const isExistingDir = typeof options.existsDir === 'function'
    ? options.existsDir
    : defaultIsExistingDir;
  const isPackaged = typeof options.isPackaged === 'boolean'
    ? options.isPackaged
    : Boolean(getElectronModule()?.app?.isPackaged);
  const resourcesPath = options.resourcesPath !== undefined
    ? options.resourcesPath
    : (typeof process.resourcesPath === 'string' && process.resourcesPath ? process.resourcesPath : null);
  const baseDir = typeof options.baseDir === 'string' && options.baseDir.trim()
    ? path.resolve(options.baseDir.trim())
    : null;
  const appDir = typeof options.appDir === 'string' && options.appDir.trim()
    ? path.resolve(options.appDir.trim())
    : null;
  const rawDataDir = typeof options.dataDir === 'string' && options.dataDir.trim()
    ? options.dataDir.trim()
    : (typeof env?.PAPERQUAY_DATA_DIR === 'string' ? env.PAPERQUAY_DATA_DIR.trim() : '');
  const dataDir = rawDataDir ? path.resolve(rawDataDir) : null;

  /** @type {Array<{ root: string; source: 'env' | 'packaged-resources' | 'packaged-sibling' | 'mcp-runtime' | 'dev-node-modules' }>} */
  const candidates = [];
  const seenRoots = new Set();

  /**
   * @param {string | null | undefined} candidateRoot
   * @param {'env' | 'packaged-resources' | 'packaged-sibling' | 'mcp-runtime' | 'dev-node-modules'} source
   */
  function pushCandidate(candidateRoot, source) {
    if (!candidateRoot || typeof candidateRoot !== 'string') return;
    const trimmed = candidateRoot.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    const dedupeKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenRoots.has(dedupeKey)) return;
    seenRoots.add(dedupeKey);
    candidates.push({ root: resolved, source });
  }

  // 1. 显式环境变量覆写
  const envRoot = typeof env?.PAPERQUAY_PDFJS_ROOT === 'string' ? env.PAPERQUAY_PDFJS_ROOT.trim() : '';
  if (envRoot) {
    pushCandidate(envRoot, 'env');
  }

  // 2. Electron 打包主进程 extraResources
  if (isPackaged && resourcesPath) {
    pushCandidate(path.join(resourcesPath, PDFJS_RESOURCES_DIR_NAME), 'packaged-resources');
  }

  // 3. 打包态纯 Node / MCP / CLI 兄弟目录与外置 mcp-runtime 目录
  if (baseDir) {
    pushCandidate(path.resolve(baseDir, '..', PDFJS_RESOURCES_DIR_NAME), 'packaged-sibling');
  }
  pushCandidate(path.resolve(__dirname, '..', PDFJS_RESOURCES_DIR_NAME), 'packaged-sibling');
  if (baseDir) {
    pushCandidate(path.resolve(baseDir, PDFJS_RESOURCES_DIR_NAME), 'mcp-runtime');
  }
  pushCandidate(path.resolve(__dirname, PDFJS_RESOURCES_DIR_NAME), 'mcp-runtime');
  if (dataDir) {
    pushCandidate(path.join(dataDir, 'mcp-runtime', PDFJS_RESOURCES_DIR_NAME), 'mcp-runtime');
  }
  if (!isPackaged && resourcesPath) {
    pushCandidate(path.join(resourcesPath, PDFJS_RESOURCES_DIR_NAME), 'packaged-resources');
  }

  // 4. 开发态 node_modules/pdfjs-dist
  if (options.disableDevFallback !== true) {
    if (appDir) {
      pushCandidate(path.resolve(appDir, '..', 'node_modules', 'pdfjs-dist'), 'dev-node-modules');
    }
    if (baseDir) {
      pushCandidate(path.resolve(baseDir, '..', 'node_modules', 'pdfjs-dist'), 'dev-node-modules');
      pushCandidate(path.resolve(baseDir, '..', '..', 'node_modules', 'pdfjs-dist'), 'dev-node-modules');
    }
    pushCandidate(path.resolve(__dirname, '..', 'node_modules', 'pdfjs-dist'), 'dev-node-modules');

    try {
      const resolvedDevModule = require.resolve(PDFJS_DEV_MODULE_SPECIFIER);
      if (resolvedDevModule) {
        pushCandidate(path.resolve(resolvedDevModule, '..', '..', '..'), 'dev-node-modules');
      }
    } catch {
      // 打包态或未安装 devDependencies 时允许跳过。
    }
  }

  for (const candidate of candidates) {
    const pdfModulePath = findPdfJsModuleInRoot(candidate.root, isExistingFile);
    if (pdfModulePath) {
      return {
        pdfModulePath,
        cmapsDir: resolveOptionalSubDir(candidate.root, 'cmaps', isExistingDir),
        standardFontsDir: resolveOptionalSubDir(candidate.root, 'standard_fonts', isExistingDir),
        imageDecodersDir: resolveOptionalSubDir(candidate.root, 'image_decoders', isExistingDir),
        assetRoot: candidate.root,
        source: candidate.source,
      };
    }
  }

  return {
    pdfModulePath: null,
    cmapsDir: null,
    standardFontsDir: null,
    imageDecodersDir: null,
    assetRoot: null,
    source: 'unavailable',
  };
}

/**
 * 便捷获取解析后的 `pdf.mjs` 绝对路径。
 * @param {Parameters<typeof resolvePdfJsRuntime>[0]} [options]
 * @returns {string | null}
 */
function resolvePdfJsModulePath(options = {}) {
  return resolvePdfJsRuntime(options).pdfModulePath;
}

async function countFiles(dirPath) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile()).length;
}

/**
 * 打包后校验 PDF.js 资源齐全。
 *
 * 除目录与代表文件外，还要求每个目录的文件数不少于源目录（`sourceRoot`）——
 * 只校验代表文件时，部分复制（例如只剩两个 bcmap）仍会通过，正是 F2 要防的丢字场景。
 * 缺目录、缺代表文件或数量不足都抛错，让打包失败。
 */
async function assertPdfJsAssets(resourcesDir, sourceRoot) {
  const root = path.join(resourcesDir, PDFJS_RESOURCES_DIR_NAME);
  const counts = {};
  const problems = [];

  for (const dirName of PDFJS_ASSET_DIRS) {
    const dirPath = path.join(root, dirName);
    let entries;

    try {
      entries = await fs.readdir(dirPath);
    } catch {
      problems.push(`PDF.js asset directory not found: ${dirPath}`);
      continue;
    }

    if (entries.length === 0) {
      problems.push(`PDF.js asset directory is empty: ${dirPath}`);
      continue;
    }

    for (const requiredFile of PDFJS_REQUIRED_FILES[dirName] ?? []) {
      try {
        await fs.access(path.join(dirPath, requiredFile));
      } catch {
        problems.push(`PDF.js asset file not found: ${path.join(dirPath, requiredFile)}`);
      }
    }

    counts[dirName] = entries.length;
  }

  if (sourceRoot) {
    for (const dirName of PDFJS_ASSET_DIRS) {
      const sourceDir = path.join(sourceRoot, dirName);

      try {
        const expected = await countFiles(sourceDir);
        const actual = counts[dirName];

        if (actual !== undefined && actual < expected) {
          problems.push(
            `PDF.js asset directory is incomplete: ${path.join(root, dirName)} has ${actual} files, expected at least ${expected}`,
          );
        }
      } catch {
        // 源目录不可读（例如跨平台打包机未安装 devDependencies）时只做代表文件校验。
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }

  return counts;
}

async function assertPdfJsRuntime(resourcesDir) {
  const root = path.join(resourcesDir, PDFJS_RESOURCES_DIR_NAME);
  const problems = [];

  for (const relativePath of PDFJS_LEGACY_REQUIRED_FILES) {
    try {
      await fs.access(path.join(root, relativePath));
    } catch {
      problems.push(`PDF.js legacy runtime file not found: ${path.join(root, relativePath)}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
}

module.exports = {
  PDFJS_ASSET_DIRS,
  PDFJS_LEGACY_REQUIRED_FILES,
  PDFJS_MODULE_RELATIVE_CANDIDATES,
  PDFJS_RESOURCES_DIR_NAME,
  PDFJS_REQUIRED_FILES,
  formatPdfJsAssetDirUrl,
  resolvePdfJsAssetRoot,
  resolvePdfJsModulePath,
  resolvePdfJsRuntime,
  assertPdfJsAssets,
  assertPdfJsRuntime,
};
