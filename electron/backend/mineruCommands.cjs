const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {
  MINERU_API_BASE,
  cleanString,
  ensureFile,
  fileNameFromPath,
  hashBytes,
  isPdf,
  now,
  parseMineruTokens,
  readRequestJson,
  readZipWithAdm,
  safeFileName,
} = require('./utils.cjs');
const { DEFAULT_DOWNLOAD_MAX_BYTES, assertSafeRemoteUrl, downloadUrlToFile } = require('./httpIO.cjs');
const {
  INLINE_IPC_JSON_MAX_BYTES,
  applyMineruIpcDeliveryPolicy,
  mergeMineruParseResults,
} = require('./mineruMerge.cjs');
const { stripSensitiveMineruFields } = require('../shared/mcpSecretGuard.cjs');
const { hasUnsafePathSyntax, isUncPath, isWithinRoot } = require('./pathPolicy.cjs');

/**
 * Lazy-load `pdfSplitter.cjs` (which pulls in `pdf-lib`) only when PDF page
 * counting or cloud auto-splitting is actually invoked, avoiding ~170ms cold
 * startup overhead for CLI commands that do not parse PDFs.
 * Keep the require specifier as a static string literal for esbuild bundling.
 * @returns {typeof import('./pdfSplitter.cjs')}
 */
function loadPdfSplitter() {
  return require('./pdfSplitter.cjs');
}

/** @type {Map<string, AbortController>} */
const activeMineruControllers = new Map();

/**
 * 取消正在进行的 MinerU 云端/本地解析请求。
 * @param {string | { requestId?: string }} args
 * @returns {{ ok: boolean; cancelled: boolean; requestId: string }}
 */
function cancelMineruCloudParse(args) {
  const requestId = cleanString(typeof args === 'string' ? args : args?.requestId);
  if (!requestId) {
    return { ok: false, cancelled: false, requestId: '' };
  }
  const controller = activeMineruControllers.get(requestId);
  if (!controller) {
    return { ok: true, cancelled: false, requestId };
  }
  if (!controller.signal.aborted) {
    /** @type {Error & { code?: string }} */
    const abortErr = new Error(`MinerU parse cancelled: ${requestId}`);
    abortErr.name = 'AbortError';
    abortErr.code = 'MINERU_PARSE_CANCELLED';
    controller.abort(abortErr);
  }
  return { ok: true, cancelled: true, requestId };
}

/**
 * 对所有对外返回的 MinerU 解析结果统一应用：
 * 1. >2 MiB（或 inlineIpcMaxBytes）路径交付策略；
 * 2. 经 mcpSecretGuard.stripSensitiveMineruFields 彻底移除 usedToken 及凭据元数据（保留正文文本不被误改）。
 *
 * @template {Record<string, any>} T
 * @param {T} rawResult
 * @param {{ inlineIpcMaxBytes?: number; requestId?: string }} [options]
 */
function finalizeMineruParseOutput(rawResult, options = {}) {
  const requestId = cleanString(options?.requestId);
  const withPolicy = applyMineruIpcDeliveryPolicy(
    {
      ...rawResult,
      ...(requestId ? { requestId } : {}),
    },
    { maxInlineBytes: options?.inlineIpcMaxBytes },
  );
  const { contentJsonText, middleJsonText, markdownText, ...metadata } = withPolicy;
  const sanitizedMetadata = stripSensitiveMineruFields(metadata);
  return {
    ...sanitizedMetadata,
    contentJsonText: contentJsonText ?? null,
    middleJsonText: middleJsonText ?? null,
    markdownText: markdownText ?? null,
  };
}

let globalMineruKeyIndex = 0;

function normalizeEndpoint(value) {
  return cleanString(value).replace(/\/+$/, '');
}

function normalizeHostname(hostname) {
  return String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function isPrivateIpv4(hostname) {
  if (typeof hostname !== 'string' || !net.isIPv4(hostname)) {
    return false;
  }
  const parts = hostname.split('.').map(Number);
  return (
    parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || parts[0] === 127
  );
}

function isLocalOrPrivateMineruHost(hostname) {
  const normalized = normalizeHostname(hostname);
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1') return true;
  if (
    normalized.length > '.local'.length
    && !normalized.startsWith('.')
    && !normalized.includes('..')
    && normalized.endsWith('.local')
  ) {
    return true;
  }
  return isPrivateIpv4(normalized);
}

/**
 * MinerU 端点白名单：官方云端（仅 HTTPS）+ 本机/局域网自建服务（不含 169.254.0.0/16 链路本地/云元数据段）。
 *
 * 不再与配置文件的 mineruApiBaseUrl 比对——配置文件是渲染层可写的，
 * 渲染层能同时改「配置端点」和「请求端点」，这个比对挡不住它。这里只允许
 * 云端官方主机与回环/RFC1918/.local 地址，阻断把本地 PDF 上传到公网攻击者主机。
 */
function isAllowedMineruEndpoint(value) {
  const raw = normalizeEndpoint(value);
  if (!raw) return true;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;

  const hostname = normalizeHostname(parsed.hostname);
  let officialHost = '';
  try {
    officialHost = normalizeHostname(new URL(MINERU_API_BASE).hostname);
  } catch {}

  if (officialHost && hostname === officialHost) {
    return parsed.protocol === 'https:';
  }
  return isLocalOrPrivateMineruHost(hostname);
}

function safeRealpathSync(filePath) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(filePath) : fs.realpathSync(filePath);
  } catch {
    return null;
  }
}

function canonicalizeExistingAncestor(filePath) {
  const absolute = path.resolve(filePath);
  const real = safeRealpathSync(absolute);
  if (real) return real;
  const suffix = [path.basename(absolute)];
  let ancestor = path.dirname(absolute);
  for (;;) {
    const realAncestor = safeRealpathSync(ancestor);
    if (realAncestor) return path.join(realAncestor, ...suffix);
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return absolute;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
}

const { comparablePath } = require('../shared/pathUtils.cjs');

function readConfiguredMineruCacheDir(appSettings) {
  try {
    return cleanString(appSettings?.getPublic?.()?.settings?.mineruCacheDir);
  } catch {
    return '';
  }
}

function isForbiddenExtractTarget(canonicalTarget, appPaths) {
  const targetComparable = comparablePath(canonicalTarget);
  const dataDir = cleanString(appPaths?.dataDir);
  if (dataDir) {
    const canonicalDataDir = canonicalizeExistingAncestor(dataDir);
    if (targetComparable === comparablePath(canonicalDataDir)) {
      return true;
    }
    if (isWithinRoot(canonicalTarget, path.join(canonicalDataDir, '.settings'))) {
      return true;
    }
  }

  for (const dbPath of [
    appPaths?.libraryDatabasePath,
    appPaths?.notesDatabasePath,
    appPaths?.ragDatabasePath,
  ]) {
    const cleaned = cleanString(dbPath);
    if (!cleaned) continue;
    const canonicalDbDir = canonicalizeExistingAncestor(path.dirname(cleaned));
    if (targetComparable === comparablePath(canonicalDbDir)) {
      return true;
    }
    const canonicalDbFile = canonicalizeExistingAncestor(cleaned);
    if (targetComparable === comparablePath(canonicalDbFile)) {
      return true;
    }
  }

  for (const reservedDir of [
    appPaths?.parseEditsDir,
    appPaths?.remotePdfDownloadDir,
    appPaths?.screenshotDir,
  ]) {
    const cleaned = cleanString(reservedDir);
    if (!cleaned) continue;
    if (isWithinRoot(canonicalTarget, canonicalizeExistingAncestor(cleaned))) {
      return true;
    }
  }

  return false;
}

/**
 * 解压目录只能落在确认的 MinerU 缓存根目录内（默认 appPaths.mineruCacheDir 或
 * 已配置且经 pathPolicy 写授权的自定义 MinerU 缓存根）。禁止解压到 appPaths.dataDir
 * 根目录、.settings、数据库目录或任意非缓存写授权目录；越界时回退到受控默认目录。
 */
function resolveExtractDir(appPaths, requestedExtractDir, fallbackName, pathPolicy, appSettings) {
  const requested = cleanString(requestedExtractDir);
  if (requested && path.isAbsolute(requested) && !isUncPath(requested) && !hasUnsafePathSyntax(requested)) {
    const absolute = path.resolve(requested);
    const canonical = canonicalizeExistingAncestor(absolute);

    if (!isForbiddenExtractTarget(canonical, appPaths)) {
      const defaultCacheRoot = cleanString(appPaths?.mineruCacheDir);
      if (defaultCacheRoot) {
        const canonicalDefaultRoot = canonicalizeExistingAncestor(defaultCacheRoot);
        if (isWithinRoot(canonical, canonicalDefaultRoot)) {
          return isWithinRoot(absolute, path.resolve(defaultCacheRoot)) ? absolute : canonical;
        }
      }

      const configuredRoot = readConfiguredMineruCacheDir(appSettings);
      if (
        configuredRoot
        && path.isAbsolute(configuredRoot)
        && !isUncPath(configuredRoot)
        && !hasUnsafePathSyntax(configuredRoot)
      ) {
        const canonicalConfiguredRoot = canonicalizeExistingAncestor(configuredRoot);
        const configuredApproved = typeof pathPolicy?.isApprovedPath === 'function'
          ? pathPolicy.isApprovedPath(canonicalConfiguredRoot, 'write')
          : Boolean(pathPolicy?.isWriteAllowed?.(canonicalConfiguredRoot));
        const targetWritable = typeof pathPolicy?.isApprovedPath === 'function'
          ? pathPolicy.isApprovedPath(canonical, 'write')
          : Boolean(pathPolicy?.isWriteAllowed?.(canonical));
        if (
          configuredApproved
          && targetWritable
          && !isForbiddenExtractTarget(canonicalConfiguredRoot, appPaths)
          && isWithinRoot(canonical, canonicalConfiguredRoot)
        ) {
          return isWithinRoot(absolute, path.resolve(configuredRoot)) ? absolute : canonical;
        }
      }
    }
  }

  return path.join(appPaths.mineruCacheDir, fallbackName);
}

const SPLIT_CHECKPOINT_ROOT_DIR_NAME = '.split-checkpoints';
const SPLIT_MANIFEST_FILE_NAME = 'split_manifest.json';
const DEFAULT_SPLIT_CHECKPOINT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 天

function buildSplitWorkDir(mineruCacheDir, fileName) {
  return path.join(
    mineruCacheDir,
    '.split-tmp',
    `${safeFileName(path.basename(fileName, '.pdf'))}-${now()}-${crypto.randomUUID()}`,
  );
}

/**
 * 基于源 PDF 规范路径、文件体积、修改时间、总页数与拆分/解析参数生成确定性指纹，
 * 供 MinerU 云端分片断点续传目录定位使用。
 *
 * @param {{
 *   pdfPath: string;
 *   fileSizeBytes: number;
 *   mtimeMs: number;
 *   totalPageCount?: number;
 *   splitPlans?: Array<{ partIndex: number; startPage: number; endPage: number }>;
 *   parseOptions?: {
 *     enableFormula?: boolean;
 *     enableTable?: boolean;
 *     language?: string;
 *     modelVersion?: string;
 *     isOcr?: boolean;
 *   };
 * }} input
 * @returns {string}
 */
function computeSplitPdfFingerprint({
  pdfPath,
  fileSizeBytes,
  mtimeMs,
  totalPageCount = 0,
  splitPlans = [],
  parseOptions = {},
}) {
  const canonicalPdfPath = comparablePath(canonicalizeExistingAncestor(pdfPath));
  const payload = JSON.stringify({
    pdfPath: canonicalPdfPath,
    fileSizeBytes: Math.max(0, Number(fileSizeBytes) || 0),
    mtimeMs: Math.floor(Number(mtimeMs) || 0),
    totalPageCount: Math.max(0, Math.floor(Number(totalPageCount) || 0)),
    splitPlans: splitPlans.map((plan) => [plan.partIndex, plan.startPage, plan.endPage]),
    parseOptions: {
      enableFormula: parseOptions.enableFormula !== false,
      enableTable: parseOptions.enableTable !== false,
      language: cleanString(parseOptions.language) || 'ch',
      modelVersion: cleanString(parseOptions.modelVersion) || 'vlm',
      isOcr: parseOptions.isOcr === true,
    },
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

/**
 * 构造受控 MinerU 分片断点续传工作目录（固定落在 mineruCacheDir/.split-checkpoints/ 内）。
 *
 * @param {string} mineruCacheDir
 * @param {string} fileName
 * @param {string} fingerprint
 * @returns {string}
 */
function buildSplitCheckpointDir(mineruCacheDir, fileName, fingerprint) {
  const checkpointRoot = path.join(mineruCacheDir, SPLIT_CHECKPOINT_ROOT_DIR_NAME);
  const safeStem = safeFileName(path.basename(fileName, '.pdf')).slice(0, 48) || 'pdf';
  const safeHash = cleanString(fingerprint).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'unknown';
  const candidate = path.join(checkpointRoot, `${safeStem}-${safeHash}`);
  const canonicalRoot = canonicalizeExistingAncestor(checkpointRoot);
  const canonicalCandidate = canonicalizeExistingAncestor(candidate);
  if (!isWithinRoot(canonicalCandidate, canonicalRoot)) {
    throw new Error('Resolved MinerU split checkpoint directory escapes cache root');
  }
  return candidate;
}

/**
 * 机会式清理超过保留期的废弃分片工作目录（默认 7 天）。
 *
 * @param {string} mineruCacheDir
 * @param {{ maxAgeMs?: number; nowMs?: number; excludeDir?: string }} [options]
 * @returns {Promise<{ prunedCount: number; prunedDirs: string[] }>}
 */
async function pruneExpiredSplitCheckpoints(mineruCacheDir, options = {}) {
  const checkpointRoot = path.join(mineruCacheDir, SPLIT_CHECKPOINT_ROOT_DIR_NAME);
  const maxAgeMs =
    typeof options.maxAgeMs === 'number' && Number.isFinite(options.maxAgeMs) && options.maxAgeMs >= 0
      ? options.maxAgeMs
      : DEFAULT_SPLIT_CHECKPOINT_MAX_AGE_MS;
  const currentNowMs =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const excludeComparable = options.excludeDir
    ? comparablePath(canonicalizeExistingAncestor(options.excludeDir))
    : '';
  const canonicalRoot = canonicalizeExistingAncestor(checkpointRoot);

  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = await fsp.readdir(checkpointRoot, { withFileTypes: true });
  } catch {
    return { prunedCount: 0, prunedDirs: [] };
  }

  /** @type {string[]} */
  const prunedDirs = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(checkpointRoot, entry.name);
    const canonicalEntry = canonicalizeExistingAncestor(entryPath);
    if (!isWithinRoot(canonicalEntry, canonicalRoot)) continue;
    if (excludeComparable && comparablePath(canonicalEntry) === excludeComparable) continue;

    let lastActivityMs = 0;
    const manifestPath = path.join(entryPath, SPLIT_MANIFEST_FILE_NAME);
    try {
      const raw = await fsp.readFile(manifestPath, 'utf8');
      const parsed = JSON.parse(raw);
      const parsedUpdated = parsed?.updatedAt ? Date.parse(String(parsed.updatedAt)) : Number.NaN;
      if (Number.isFinite(parsedUpdated) && parsedUpdated > 0) {
        lastActivityMs = parsedUpdated;
      }
    } catch {}

    if (lastActivityMs <= 0) {
      const stat = await fsp.stat(entryPath).catch(() => null);
      if (stat) {
        lastActivityMs = stat.mtimeMs;
      }
    }

    if (lastActivityMs > 0 && currentNowMs - lastActivityMs > maxAgeMs) {
      await fsp.rm(entryPath, { recursive: true, force: true }).catch(() => {});
      prunedDirs.push(entryPath);
    }
  }

  return { prunedCount: prunedDirs.length, prunedDirs };
}

/**
 * 校验目标文件存在于指定根目录内且为非空常规文件。
 * @param {unknown} filePath
 * @param {string} rootDir
 * @returns {Promise<boolean>}
 */
async function isNonEmptyRegularFileWithin(filePath, rootDir) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  const canonicalRoot = canonicalizeExistingAncestor(rootDir);
  const canonicalFile = canonicalizeExistingAncestor(filePath);
  if (!isWithinRoot(canonicalFile, canonicalRoot)) return false;
  const stat = await fsp.stat(filePath).catch(() => null);
  return Boolean(stat?.isFile() && stat.size > 0);
}

/**
 * 校验 split_manifest.json 中标记为 done 的分片产物在磁盘上依然完整可用。
 * @param {Record<string, any>} partEntry
 * @param {string} splitWorkDir
 * @returns {Promise<boolean>}
 */
async function verifyCompletedSplitPartOnDisk(partEntry, splitWorkDir) {
  if (!partEntry || partEntry.status !== 'done') return false;
  if (typeof partEntry.outputDir !== 'string' || !partEntry.outputDir.trim()) return false;

  const canonicalRoot = canonicalizeExistingAncestor(splitWorkDir);
  const canonicalOutputDir = canonicalizeExistingAncestor(partEntry.outputDir);
  if (!isWithinRoot(canonicalOutputDir, canonicalRoot)) return false;

  const dirStat = await fsp.stat(partEntry.outputDir).catch(() => null);
  if (!dirStat?.isDirectory()) return false;

  const artifactPaths = [
    partEntry.contentJsonPath,
    partEntry.middleJsonPath,
    partEntry.markdownPath,
  ].filter((candidate) => typeof candidate === 'string' && candidate.trim().length > 0);

  if (artifactPaths.length === 0) {
    return false;
  }

  for (const artifactPath of artifactPaths) {
    const valid = await isNonEmptyRegularFileWithin(artifactPath, splitWorkDir);
    if (!valid) return false;
  }

  return true;
}

/**
 * 读取并校验已有 split_manifest.json；若指纹或分片边界不匹配则返回 null。
 * @param {string} manifestPath
 * @param {string} expectedFingerprint
 * @param {Array<{ partIndex: number; startPage: number; endPage: number; pageCount: number; pageOffset: number }>} splitPlans
 * @returns {Promise<Record<string, any> | null>}
 */
async function loadSplitManifest(manifestPath, expectedFingerprint, splitPlans) {
  try {
    const raw = await fsp.readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed
      || typeof parsed !== 'object'
      || parsed.version !== 1
      || parsed.fingerprint !== expectedFingerprint
      || !Array.isArray(parsed.parts)
      || parsed.parts.length !== splitPlans.length
    ) {
      return null;
    }

    for (let i = 0; i < splitPlans.length; i += 1) {
      const plan = splitPlans[i];
      const entry = parsed.parts[i];
      if (
        !entry
        || typeof entry !== 'object'
        || entry.partIndex !== plan.partIndex
        || entry.pageStart !== plan.startPage
        || entry.pageEnd !== plan.endPage
      ) {
        return null;
      }
    }

    return parsed;
  } catch {
    return null;
  }
}

/**
 * 原子写入 split_manifest.json，防止并发或中断导致半写入损坏。
 * @param {string} manifestPath
 * @param {Record<string, any>} manifest
 */
async function writeSplitManifestAtomic(manifestPath, manifest) {
  await fsp.mkdir(path.dirname(manifestPath), { recursive: true });
  const serialized = JSON.stringify(manifest, null, 2);
  const tempPath = `${manifestPath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsp.writeFile(tempPath, serialized, 'utf8');
    await fsp.rename(tempPath, manifestPath);
  } catch {
    await fsp.rm(tempPath, { force: true }).catch(() => {});
    await fsp.writeFile(manifestPath, serialized, 'utf8');
  }
}

const DEFAULT_MINERU_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MINERU_TRANSFER_TIMEOUT_MS = 180_000;
const DEFAULT_MINERU_POLL_MAX_RETRIES = 5;
const DEFAULT_MINERU_POLL_RETRY_BASE_MS = 1_500;
const MAX_MINERU_POLL_RETRY_DELAY_MS = 30_000;
const MAX_MINERU_REDIRECTS = 5;

const MAX_CLOUD_PAGES_PER_BATCH = 200;
const DEFAULT_SPLIT_CHUNK_PAGES = 150;
const MAX_CLOUD_FILE_SIZE_BYTES = 200 * 1024 * 1024; // 200 MB
const TARGET_SPLIT_FILE_SIZE_BYTES = 180 * 1024 * 1024; // 180 MB 安全余量

function isOfficialMineruCloudEndpoint(value) {
  const raw = normalizeEndpoint(value);
  if (!raw) return true;

  let parsed;
  let officialHost = '';
  try {
    parsed = new URL(raw);
    officialHost = normalizeHostname(new URL(MINERU_API_BASE).hostname);
  } catch {
    return false;
  }

  return Boolean(officialHost && normalizeHostname(parsed.hostname) === officialHost);
}

function isMineruV4BatchApiEndpoint(value) {
  const raw = normalizeEndpoint(value);
  if (!raw) return true;
  if (isOfficialMineruCloudEndpoint(raw)) return true;

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }

  const hostname = normalizeHostname(parsed.hostname);
  return (
    hostname === 'mineru.net'
    || hostname.endsWith('.mineru.net')
    || /\/api\/v4\/?$/.test(parsed.pathname)
  );
}

function parseLocalMineruBaseUrl(apiBaseUrl) {
  let base;
  try {
    base = new URL(apiBaseUrl);
  } catch {
    throw new Error('Enter a valid MinerU HTTP(S) base URL');
  }
  if (
    (base.protocol !== 'http:' && base.protocol !== 'https:')
    || base.username
    || base.password
    || base.search
    || base.hash
  ) {
    throw new Error('Enter a valid MinerU HTTP(S) base URL');
  }
  return base;
}

async function hasExternalReadableSourcePdf(pdfPath, extractDir) {
  const sourceStat = await fsp.stat(pdfPath).catch(() => null);
  const resolvedPdfPath = path.resolve(pdfPath);
  const resolvedExtractDir = path.resolve(extractDir);
  const relativePdfPath = path.relative(resolvedExtractDir, resolvedPdfPath);
  return Boolean(
    sourceStat?.isFile()
    && (relativePdfPath === '..'
      || relativePdfPath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePdfPath)),
  );
}

/**
 * 仅官方云端触发 >200 页或 >200 MB 自动拆分；本地/局域网自建服务不强行拆分。
 * 文件体积超限时，按估算每页体积计算每卷安全页数。
 */
function planMineruCloudSplits({
  totalPageCount,
  fileSizeBytes = 0,
  isOfficialCloud = true,
  maxPagesPerBatch = MAX_CLOUD_PAGES_PER_BATCH,
  maxFileSizeBytes = MAX_CLOUD_FILE_SIZE_BYTES,
  defaultSplitChunkPages = DEFAULT_SPLIT_CHUNK_PAGES,
  targetSplitFileSizeBytes = TARGET_SPLIT_FILE_SIZE_BYTES,
}) {
  if (!isOfficialCloud) {
    return null;
  }
  const safePages = Math.max(0, Math.floor(Number(totalPageCount) || 0));
  const safeSize = Math.max(0, Number(fileSizeBytes) || 0);
  const exceedsPages = safePages > maxPagesPerBatch;
  const exceedsSize = safeSize > maxFileSizeBytes;

  if (!exceedsPages && !exceedsSize) {
    return null;
  }

  if (safePages <= 1) {
    // 单页本身已超过 200 MB 无法继续按页拆分，由调用方给出清晰错误
    return exceedsSize ? [] : null;
  }

  let pagesPerPart = Math.max(1, Math.floor(defaultSplitChunkPages));
  if (exceedsSize) {
    const bytesPerPage = safeSize / safePages;
    const sizeSafePages = Math.max(1, Math.floor(targetSplitFileSizeBytes / Math.max(bytesPerPage, 1)));
    pagesPerPart = Math.min(pagesPerPart, sizeSafePages);
  }

  return loadPdfSplitter().planPdfSplits(safePages, pagesPerPart);
}

function createHttpStatusError(label, status, bodyText) {
  /** @type {Error & { httpStatus?: number }} */
  const err = new Error(`${label} HTTP ${status}: ${bodyText}`);
  err.httpStatus = status;
  return err;
}

function isRetryablePollError(error) {
  if (
    error?.code === 'SSRF_BLOCKED'
    || error?.code === 'HTTP_TOO_MANY_REDIRECTS'
    || error?.code === 'HTTP_REDIRECT_UNSUPPORTED'
  ) {
    return false;
  }
  const status = typeof error?.httpStatus === 'number' ? error.httpStatus : null;
  if (status === 401 || status === 403) return false;
  if (status === 429 || (status !== null && status >= 500 && status < 600)) return true;
  if (status !== null) return false;
  // 无 HTTP 状态码且来自网络抖动/超时（fetch TypeError、TimeoutError、ECONNRESET 等）
  return error?.isNonRetryableApiError !== true;
}

function withTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' && timeoutMs > 0) {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function combineAbortSignals(parentSignal, timeoutMs) {
  const timeoutSignal = withTimeoutSignal(timeoutMs);
  if (!parentSignal) return timeoutSignal;
  if (!timeoutSignal) return parentSignal;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([parentSignal, timeoutSignal]);
  }
  return parentSignal;
}

function createAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('MinerU parse aborted');
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

function sleepWithSignal(delayMs, signal) {
  throwIfAborted(signal);
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * @param {string} code
 * @param {string} message
 * @param {unknown} [cause]
 */
function createTransferSecurityError(code, message, cause) {
  /** @type {Error & { code?: string; cause?: unknown; isNonRetryableApiError?: boolean }} */
  const error = new Error(message);
  error.code = code;
  error.isNonRetryableApiError = true;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function getResponseHeader(response, name) {
  if (!response?.headers) return null;
  if (typeof response.headers.get === 'function') {
    return response.headers.get(name);
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(response.headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      return value;
    }
  }
  return null;
}

/**
 * 校验 MinerU 传输 URL（上传 uploadUrl、结果包 full_zip_url 及重定向跳转目标）。
 * - 官方云端模式：强制 https、禁止内嵌凭据，经 httpIO.assertSafeRemoteUrl 校验 DNS 并阻断回环/私有/链路本地/保留地址。
 * - 自建本地/局域网模式：严格限制在本地/RFC1918/.local 信任边界内且阻断 169.254.0.0/16 与公网外泄。
 *
 * @param {string} rawUrl
 * @param {string} [apiBaseUrl]
 * @param {{ label?: string; lookup?: Function; failClosedOnLookupError?: boolean }} [options]
 * @returns {Promise<URL>}
 */
async function validateMineruTransferUrl(rawUrl, apiBaseUrl = MINERU_API_BASE, options = {}) {
  const label = cleanString(options?.label) || 'MinerU transfer';
  const trimmedUrl = cleanString(rawUrl);
  if (!trimmedUrl) {
    throw createTransferSecurityError('SSRF_BLOCKED', `${label} URL is empty`);
  }

  let parsed;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw createTransferSecurityError('SSRF_BLOCKED', `${label} URL is invalid`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw createTransferSecurityError('SSRF_BLOCKED', `${label} URL must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw createTransferSecurityError('SSRF_BLOCKED', `${label} URL with embedded credentials is not allowed`);
  }

  const normalizedBase = normalizeEndpoint(apiBaseUrl) || MINERU_API_BASE;
  if (!isAllowedMineruEndpoint(normalizedBase)) {
    throw createTransferSecurityError(
      'SSRF_BLOCKED',
      `MinerU API endpoint is not allowed: ${normalizedBase}`,
    );
  }

  if (isOfficialMineruCloudEndpoint(normalizedBase)) {
    if (parsed.protocol !== 'https:') {
      throw createTransferSecurityError(
        'SSRF_BLOCKED',
        `${label} URL in official MinerU cloud mode must use https`,
      );
    }
    return await assertSafeRemoteUrl(parsed.toString(), {
      lookup: options?.lookup,
      failClosedOnLookupError: options?.failClosedOnLookupError,
    });
  }

  // 自建本地/局域网模式：严格限定本地/RFC1918/.local 边界，阻断公网外泄与 169.254.0.0/16。
  const hostname = normalizeHostname(parsed.hostname);
  if (!isLocalOrPrivateMineruHost(hostname) || !isAllowedMineruEndpoint(parsed.toString())) {
    throw createTransferSecurityError(
      'SSRF_BLOCKED',
      `${label} URL is outside the allowed local/LAN MinerU boundary: ${parsed.origin}`,
    );
  }

  if (typeof options?.lookup === 'function' && net.isIP(hostname) === 0) {
    let resolved;
    try {
      resolved = await options.lookup(hostname, { all: true });
    } catch (error) {
      if (error?.code === 'SSRF_BLOCKED') throw error;
      throw createTransferSecurityError(
        'SSRF_BLOCKED',
        `${label} host could not be resolved within local/LAN boundary: ${hostname}`,
        error,
      );
    }
    const records = (Array.isArray(resolved) ? resolved : (resolved ? [resolved] : []))
      .filter((record) => record && typeof record.address === 'string' && record.address.trim());
    if (records.length === 0) {
      throw createTransferSecurityError(
        'SSRF_BLOCKED',
        `${label} host returned no DNS records: ${hostname}`,
      );
    }
    for (const record of records) {
      const addr = normalizeHostname(record.address);
      if (addr !== '::1' && !isPrivateIpv4(addr)) {
        throw createTransferSecurityError(
          'SSRF_BLOCKED',
          `${label} host resolved outside the allowed local/LAN MinerU boundary: ${hostname}`,
        );
      }
    }
  }

  return parsed;
}

/**
 * 禁用自动跨边界重定向，逐跳重验 validateMineruTransferUrl 并在跨源时剥离 Authorization。
 *
 * @param {{
 *   url: string;
 *   apiBaseUrl: string;
 *   fetchFn: Function;
 *   label: string;
 *   timeoutMs: number;
 *   signal?: AbortSignal;
 *   method?: string;
 *   headers?: Record<string, string>;
 *   body?: any;
 *   validateInitialUrl?: boolean;
 *   lookup?: Function;
 *   failClosedOnLookupError?: boolean;
 * }} params
 */
async function fetchWithValidatedMineruRedirects({
  url,
  apiBaseUrl,
  fetchFn,
  label,
  timeoutMs,
  signal,
  method = 'GET',
  headers,
  body,
  validateInitialUrl = true,
  lookup,
  failClosedOnLookupError,
}) {
  const validationOpts = { label, lookup, failClosedOnLookupError };
  let currentParsed = validateInitialUrl
    ? await validateMineruTransferUrl(url, apiBaseUrl, validationOpts)
    : new URL(url);
  let currentUrl = currentParsed.toString();
  let currentOrigin = currentParsed.origin;
  let activeHeaders = headers ? { ...headers } : undefined;
  let activeMethod = method;
  let activeBody = body;

  const hasBudget = typeof timeoutMs === 'number' && timeoutMs > 0;
  const deadline = hasBudget ? Date.now() + timeoutMs : 0;

  for (let hop = 0; hop <= MAX_MINERU_REDIRECTS; hop += 1) {
    throwIfAborted(signal);
    let remainingMs = timeoutMs;
    if (hasBudget) {
      remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const timeoutErr = createTransferSecurityError(
          'HTTP_TIMEOUT',
          `${label} request timed out after ${timeoutMs} ms`,
        );
        timeoutErr.isNonRetryableApiError = false;
        throw timeoutErr;
      }
    }

    /** @type {RequestInit} */
    const init = {
      ...(activeMethod && activeMethod !== 'GET' ? { method: activeMethod } : {}),
      ...(activeHeaders ? { headers: activeHeaders } : {}),
      ...(activeBody !== undefined ? { body: activeBody } : {}),
      redirect: 'manual',
      signal: combineAbortSignals(signal, remainingMs),
    };

    const response = await fetchFn(currentUrl, init);
    if (response.status >= 300 && response.status < 400) {
      const location = getResponseHeader(response, 'location');
      if (!location) {
        return response;
      }
      await response.body?.cancel?.().catch(() => {});
      if (hop === MAX_MINERU_REDIRECTS) {
        throw createTransferSecurityError(
          'HTTP_TOO_MANY_REDIRECTS',
          `${label} exceeded maximum redirect hops`,
        );
      }
      let nextUrlString;
      try {
        nextUrlString = new URL(location, currentUrl).toString();
      } catch {
        throw createTransferSecurityError(
          'SSRF_BLOCKED',
          `${label} returned malformed redirect location`,
        );
      }
      const nextParsed = await validateMineruTransferUrl(nextUrlString, apiBaseUrl, validationOpts);
      if (response.status === 303 && activeMethod !== 'GET' && activeMethod !== 'HEAD') {
        if (activeMethod === 'PUT') {
          throw createTransferSecurityError(
            'HTTP_REDIRECT_UNSUPPORTED',
            `${label} returned HTTP 303 redirect on PUT upload`,
          );
        }
        activeMethod = 'GET';
        activeBody = undefined;
      }
      if (nextParsed.origin !== currentOrigin && activeHeaders) {
        const stripped = { ...activeHeaders };
        for (const key of Object.keys(stripped)) {
          if (key.toLowerCase() === 'authorization') {
            delete stripped[key];
          }
        }
        activeHeaders = Object.keys(stripped).length > 0 ? stripped : undefined;
      }
      currentParsed = nextParsed;
      currentUrl = nextParsed.toString();
      currentOrigin = nextParsed.origin;
      continue;
    }

    return response;
  }

  throw createTransferSecurityError(
    'HTTP_TOO_MANY_REDIRECTS',
    `${label} exceeded maximum redirect hops`,
  );
}

async function writeResponseToTempFile(zipResponse, tempZipPath, { maxBytes, signal }) {
  if (!zipResponse.ok) {
    await zipResponse.body?.cancel?.().catch(() => {});
    throw new Error(`MinerU zip download failed: HTTP ${zipResponse.status}`);
  }
  const declared = Number(getResponseHeader(zipResponse, 'content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await zipResponse.body?.cancel?.().catch(() => {});
    /** @type {Error & { code?: string }} */
    const err = new Error(`MinerU zip download response exceeds the ${maxBytes} byte limit`);
    err.code = 'HTTP_RESPONSE_TOO_LARGE';
    throw err;
  }

  await fsp.mkdir(path.dirname(tempZipPath), { recursive: true });

  if (zipResponse.body && typeof zipResponse.body.getReader === 'function') {
    const partialPath = `${tempZipPath}.${crypto.randomBytes(6).toString('hex')}.partial`;
    const reader = zipResponse.body.getReader();
    let handle;
    let total = 0;
    try {
      handle = await fsp.open(partialPath, 'wx', 0o600);
      for (;;) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          /** @type {Error & { code?: string }} */
          const err = new Error(`MinerU zip download response exceeds the ${maxBytes} byte limit`);
          err.code = 'HTTP_RESPONSE_TOO_LARGE';
          throw err;
        }
        await handle.write(value);
      }
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fsp.rename(partialPath, tempZipPath);
    } finally {
      try { reader.releaseLock(); } catch {}
      if (handle) await handle.close().catch(() => {});
      await fsp.rm(partialPath, { force: true }).catch(() => {});
    }
    return;
  }

  const buffer = Buffer.from(await zipResponse.arrayBuffer());
  if (buffer.length > maxBytes) {
    /** @type {Error & { code?: string }} */
    const err = new Error(`MinerU zip download response exceeds the ${maxBytes} byte limit`);
    err.code = 'HTTP_RESPONSE_TOO_LARGE';
    throw err;
  }
  await fsp.writeFile(tempZipPath, buffer);
}

/**
 * @param {{
 *   url: string;
 *   apiBaseUrl?: string;
 *   tempZipPath: string;
 *   timeoutMs: number;
 *   maxBytes: number;
 *   signal?: AbortSignal;
 *   fetchImpl?: Function;
 *   downloadUrlToFileImpl?: Function;
 *   dnsLookup?: Function;
 * }} params
 */
async function downloadMineruZipToTempFile({
  url,
  apiBaseUrl = MINERU_API_BASE,
  tempZipPath,
  timeoutMs,
  maxBytes,
  signal,
  fetchImpl,
  downloadUrlToFileImpl,
  dnsLookup,
}) {
  const isOfficialCloud = isOfficialMineruCloudEndpoint(apiBaseUrl);
  const failClosedOnLookupError =
    typeof fetchImpl === 'function' && dnsLookup === undefined ? false : undefined;

  const validatedUrl = await validateMineruTransferUrl(url, apiBaseUrl, {
    label: 'MinerU zip download',
    lookup: dnsLookup,
    failClosedOnLookupError,
  });
  const safeUrl = validatedUrl.toString();

  if (typeof downloadUrlToFileImpl === 'function') {
    await downloadUrlToFileImpl(safeUrl, tempZipPath, {
      timeoutMs,
      maxBytes,
      signal,
      label: 'MinerU zip download',
      ssrfGuard: isOfficialCloud,
      ...(dnsLookup !== undefined ? { lookup: dnsLookup } : {}),
    });
    return;
  }

  // 官方云端模式且未注入自定义 fetchImpl：走 httpIO.downloadUrlToFile(ssrfGuard: true)，
  // 获得 DNS 钉扎防重绑定、逐跳重定向 SSRF 校验与流式原子落盘。
  if (typeof fetchImpl !== 'function' && isOfficialCloud) {
    await downloadUrlToFile(safeUrl, tempZipPath, {
      timeoutMs,
      maxBytes,
      signal,
      label: 'MinerU zip download',
      ssrfGuard: true,
      ...(dnsLookup !== undefined ? { lookup: dnsLookup } : {}),
    });
    return;
  }

  // 自建本地/局域网模式（或测试注入自定义 fetchImpl）：强制 redirect: 'manual' 逐跳校验
  // validateMineruTransferUrl，阻断跨边界重定向外泄或访问 169.254.0.0/16，并流式限额落盘。
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const zipResponse = await fetchWithValidatedMineruRedirects({
    url: safeUrl,
    apiBaseUrl,
    fetchFn,
    label: 'MinerU zip download',
    timeoutMs,
    signal,
    method: 'GET',
    validateInitialUrl: false,
    lookup: dnsLookup,
    failClosedOnLookupError,
  });
  await writeResponseToTempFile(zipResponse, tempZipPath, { maxBytes, signal });
}

async function readMineruJsonResponse(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw createHttpStatusError(label, response.status, text);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    /** @type {Error & { isNonRetryableApiError?: boolean }} */
    const parseErr = new Error(`${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    parseErr.isNonRetryableApiError = true;
    throw parseErr;
  }
}

/**
 * 单个具体的 PDF 文件的 MinerU 云端解析生命周期（申请、上传、轮询、下载解压）
 * @param {Record<string, any>} args
 */
async function runSingleMineruParse({
  pdfPath,
  fileName,
  dataId,
  tokens,
  apiBaseUrl,
  options,
  extractDir,
  fetchImpl,
  downloadUrlToFileImpl,
  dnsLookup,
  signal,
}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const failClosedOnLookupError =
    typeof fetchImpl === 'function' && dnsLookup === undefined ? false : undefined;
  const abortSignal = signal ?? options.signal;
  const uploadUrlEndpoint = `${apiBaseUrl}/file-urls/batch`;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_MINERU_REQUEST_TIMEOUT_MS;
  const uploadTimeoutMs =
    typeof options.uploadTimeoutMs === 'number' && options.uploadTimeoutMs > 0
      ? options.uploadTimeoutMs
      : DEFAULT_MINERU_TRANSFER_TIMEOUT_MS;
  const downloadTimeoutMs =
    typeof options.downloadTimeoutMs === 'number' && options.downloadTimeoutMs > 0
      ? options.downloadTimeoutMs
      : DEFAULT_MINERU_TRANSFER_TIMEOUT_MS;
  const maxZipDownloadBytes =
    typeof options.maxZipDownloadBytes === 'number' && options.maxZipDownloadBytes > 0
      ? Math.floor(options.maxZipDownloadBytes)
      : DEFAULT_DOWNLOAD_MAX_BYTES;
  const maxPollRetries =
    typeof options.maxPollRetries === 'number' && options.maxPollRetries >= 0
      ? Math.floor(options.maxPollRetries)
      : DEFAULT_MINERU_POLL_MAX_RETRIES;
  const retryBaseDelayMs =
    typeof options.retryBaseDelayMs === 'number' && options.retryBaseDelayMs >= 0
      ? options.retryBaseDelayMs
      : DEFAULT_MINERU_POLL_RETRY_BASE_MS;

  const enableFormula = options.enableFormula !== false;
  const enableTable = options.enableTable !== false;
  const language = cleanString(options.language) || 'ch';
  const modelVersion = cleanString(options.modelVersion) || 'vlm';
  const isOcr = options.isOcr === true;

  // 轮询调度（Round-Robin）选择初始 key，并支持故障切换
  const startKeyIndex = globalMineruKeyIndex % tokens.length;
  globalMineruKeyIndex = (globalMineruKeyIndex + 1) % 1000000;

  let activeToken = null;
  let batchId = null;
  let uploadUrl = null;
  const keyAttemptErrors = [];

  for (let attempt = 0; attempt < tokens.length; attempt++) {
    throwIfAborted(abortSignal);
    const candidateToken = tokens[(startKeyIndex + attempt) % tokens.length];
    try {
      const uploadResponse = await fetchWithValidatedMineruRedirects({
        url: uploadUrlEndpoint,
        apiBaseUrl,
        fetchFn,
        label: 'MinerU upload URL',
        timeoutMs: requestTimeoutMs,
        signal: abortSignal,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${candidateToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          enable_formula: enableFormula,
          enable_table: enableTable,
          language,
          model_version: modelVersion,
          files: [{ name: fileName, data_id: dataId, is_ocr: isOcr }],
        }),
        validateInitialUrl: false,
        lookup: dnsLookup,
        failClosedOnLookupError,
      });
      const uploadEnvelope = await readRequestJson(uploadResponse, 'MinerU upload URL');

      if (uploadEnvelope.code !== 0) {
        const errMsg = uploadEnvelope.msg || uploadEnvelope.message || 'MinerU upload URL failed';
        throw new Error(errMsg);
      }

      const curBatchId = uploadEnvelope.data?.batch_id;
      const curUploadUrl = uploadEnvelope.data?.file_urls?.[0];
      if (!curBatchId || !curUploadUrl) {
        throw new Error('MinerU did not return an upload URL');
      }

      activeToken = candidateToken;
      batchId = curBatchId;
      uploadUrl = curUploadUrl;
      break;
    } catch (error) {
      if (
        abortSignal?.aborted
        || error?.code === 'SSRF_BLOCKED'
        || error?.code === 'HTTP_TOO_MANY_REDIRECTS'
      ) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      keyAttemptErrors.push(`Key #${attempt + 1}: ${message}`);
      if (attempt + 1 < tokens.length) {
        continue;
      }
      break;
    }
  }

  if (!activeToken || !batchId || !uploadUrl) {
    if (tokens.length > 1) {
      throw new Error(`全部 ${tokens.length} 个 MinerU Key 均调用失败（已尝试轮询与故障重试）：\n${keyAttemptErrors.join('\n')}`);
    }
    throw new Error(keyAttemptErrors[0] || 'MinerU upload URL failed');
  }

  throwIfAborted(abortSignal);
  const validatedUploadUrl = await validateMineruTransferUrl(uploadUrl, apiBaseUrl, {
    label: 'MinerU PDF upload',
    lookup: dnsLookup,
    failClosedOnLookupError,
  });
  const pdfBuffer = await fsp.readFile(pdfPath);
  const putResponse = await fetchWithValidatedMineruRedirects({
    url: validatedUploadUrl.toString(),
    apiBaseUrl,
    fetchFn,
    label: 'MinerU PDF upload',
    timeoutMs: uploadTimeoutMs,
    signal: abortSignal,
    method: 'PUT',
    body: pdfBuffer,
    validateInitialUrl: false,
    lookup: dnsLookup,
    failClosedOnLookupError,
  });
  if (!putResponse.ok) throw new Error(`MinerU PDF upload failed: HTTP ${putResponse.status}`);

  const timeoutAt = Date.now() + (options.timeoutSecs ?? 900) * 1000;
  const intervalMs =
    typeof options.pollIntervalMs === 'number' && options.pollIntervalMs >= 0
      ? options.pollIntervalMs
      : Math.max(1, options.pollIntervalSecs ?? 5) * 1000;
  let finalResult = null;
  let consecutivePollErrors = 0;

  while (Date.now() < timeoutAt) {
    throwIfAborted(abortSignal);
    if (intervalMs > 0) {
      await sleepWithSignal(Math.min(intervalMs, Math.max(0, timeoutAt - Date.now())), abortSignal);
    }
    throwIfAborted(abortSignal);
    if (Date.now() >= timeoutAt) break;

    let statusEnvelope;
    try {
      const statusResponse = await fetchWithValidatedMineruRedirects({
        url: `${apiBaseUrl}/extract-results/batch/${batchId}`,
        apiBaseUrl,
        fetchFn,
        label: 'MinerU status',
        timeoutMs: requestTimeoutMs,
        signal: abortSignal,
        method: 'GET',
        headers: { Authorization: `Bearer ${activeToken}`, Accept: '*/*' },
        validateInitialUrl: false,
        lookup: dnsLookup,
        failClosedOnLookupError,
      });
      statusEnvelope = await readMineruJsonResponse(statusResponse, 'MinerU status');
      consecutivePollErrors = 0;
    } catch (pollError) {
      if (abortSignal?.aborted) {
        throw pollError;
      }
      if (!isRetryablePollError(pollError)) {
        throw pollError;
      }
      consecutivePollErrors += 1;
      if (consecutivePollErrors > maxPollRetries) {
        throw pollError;
      }
      const backoffMs = Math.min(
        retryBaseDelayMs * (2 ** (consecutivePollErrors - 1)),
        MAX_MINERU_POLL_RETRY_DELAY_MS,
      );
      const remainingMs = timeoutAt - Date.now();
      if (remainingMs <= 0) {
        throw pollError;
      }
      if (backoffMs > 0) {
        await sleepWithSignal(Math.min(backoffMs, remainingMs), abortSignal);
      }
      continue;
    }

    if (statusEnvelope.code !== 0) {
      throw new Error(statusEnvelope.msg || statusEnvelope.message || 'MinerU status failed');
    }

    const results = Array.isArray(statusEnvelope.data?.extract_result)
      ? statusEnvelope.data.extract_result
      : [statusEnvelope.data?.extract_result].filter(Boolean);
    const current = results.find((item) => item.data_id === dataId || item.file_name === fileName) ?? results[0];
    if (!current) continue;

    if (current.state === 'done') {
      finalResult = current;
      break;
    }

    if (current.state === 'failed') {
      const rawErrMsg = current.err_msg || 'MinerU parse failed';
      if (
        /\b200\s*pages?\b|200\s*页|page\s*(?:count|limit|num)[^.\n]{0,24}\b200\b|exceeds?\s*(?:page|max(?:imum)?\s*page|the\s*200[\s-]*page)|exceeds?\s*limit/i.test(rawErrMsg)
      ) {
        throw new Error(
          `MinerU 解析失败：PDF 页数超出 MinerU 云端单次 200 页限制（服务端提示: ${rawErrMsg}）。建议：请使用 PDF 工具将文档按 100~150 页拆分为分卷后再试；或在设置中配置本地部署的 MinerU 服务以解除页数限制。`,
        );
      }
      throw new Error(rawErrMsg);
    }
  }

  throwIfAborted(abortSignal);
  if (!finalResult?.full_zip_url) {
    throw new Error(`MinerU parse timed out or missed full_zip_url: ${batchId}`);
  }

  const skipOriginPdf = await hasExternalReadableSourcePdf(pdfPath, extractDir);

  // 先经 httpIO.downloadUrlToFile 流式限额下载至临时文件再解包，避免无上限 arrayBuffer() 内存暴涨。
  const tempZipPath = path.join(os.tmpdir(), `paperquay-mineru-${process.pid}-${crypto.randomUUID()}.zip`);
  let extracted;
  try {
    await downloadMineruZipToTempFile({
      url: finalResult.full_zip_url,
      apiBaseUrl,
      tempZipPath,
      timeoutMs: downloadTimeoutMs,
      maxBytes: maxZipDownloadBytes,
      signal: abortSignal,
      fetchImpl,
      downloadUrlToFileImpl,
      dnsLookup,
    });
    const zipBuffer = await fsp.readFile(tempZipPath);
    extracted = await readZipWithAdm(
      zipBuffer,
      extractDir,
      { skipOriginPdf },
    );
  } finally {
    await fsp.rm(tempZipPath, { force: true }).catch(() => {});
  }

  return {
    batchId,
    dataId,
    fileName,
    state: finalResult.state,
    fullZipUrl: finalResult.full_zip_url,
    ...extracted,
  };
}

/**
 * 自建本地/局域网 MinerU `/file_parse` 免 Token 解析（multipart 上传 PDF 并解包 ZIP）。
 * @param {Record<string, any>} args
 */
async function runLocalMineruParse({
  pdfPath,
  fileName,
  dataId,
  apiBaseUrl,
  options,
  extractDir,
  fetchImpl,
  dnsLookup,
  signal,
}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const failClosedOnLookupError =
    typeof fetchImpl === 'function' && dnsLookup === undefined ? false : undefined;
  const abortSignal = signal ?? options.signal;
  throwIfAborted(abortSignal);

  const parsedBase = parseLocalMineruBaseUrl(apiBaseUrl);
  const base = parsedBase.href.replace(/\/+$/, '').replace(/\/file_parse$/, '');
  const targetUrl = `${base}/file_parse`;

  await validateMineruTransferUrl(targetUrl, apiBaseUrl, {
    label: 'Local MinerU /file_parse',
    lookup: dnsLookup,
    failClosedOnLookupError,
  });

  const timeoutSecs = Math.max(1, Number(options.timeoutSecs) || 900);
  const requestSignal = combineAbortSignals(abortSignal, timeoutSecs * 1000);
  const maxZipDownloadBytes =
    typeof options.maxZipDownloadBytes === 'number' && options.maxZipDownloadBytes > 0
      ? Math.floor(options.maxZipDownloadBytes)
      : DEFAULT_DOWNLOAD_MAX_BYTES;

  const pdfBytes = await fsp.readFile(pdfPath);
  const pdfBlob = new Blob([pdfBytes], { type: 'application/pdf' });
  const form = new FormData();
  form.append('files', pdfBlob, fileName);
  form.append('backend', 'pipeline');
  form.append('parse_method', options.isOcr ? 'ocr' : 'auto');
  form.append('lang_list', cleanString(options.language) || 'ch');
  form.append('formula_enable', String(options.enableFormula !== false));
  form.append('table_enable', String(options.enableTable !== false));
  form.append('return_md', 'true');
  form.append('return_middle_json', 'true');
  form.append('return_content_list', 'true');
  form.append('return_images', 'true');
  form.append('response_format_zip', 'true');

  const response = await fetchFn(targetUrl, {
    method: 'POST',
    body: form,
    signal: requestSignal,
    redirect: 'error',
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(`Local MinerU /file_parse HTTP ${response.status}: ${detail || response.statusText || ''}`);
  }

  const skipOriginPdf = await hasExternalReadableSourcePdf(pdfPath, extractDir);
  const tempZipPath = path.join(os.tmpdir(), `paperquay-mineru-local-${process.pid}-${crypto.randomUUID()}.zip`);
  let extracted;
  try {
    await writeResponseToTempFile(response, tempZipPath, {
      maxBytes: maxZipDownloadBytes,
      signal: abortSignal,
    });
    const zip = await fsp.readFile(tempZipPath);
    if (zip.length < 2 || zip[0] !== 0x50 || zip[1] !== 0x4b) {
      throw new Error('Local MinerU did not return the requested ZIP archive');
    }
    extracted = await readZipWithAdm(zip, extractDir, { skipOriginPdf });
  } finally {
    await fsp.rm(tempZipPath, { force: true }).catch(() => {});
  }

  return {
    batchId: getResponseHeader(response, 'x-mineru-task-id') || dataId,
    dataId,
    fileName,
    state: 'done',
    fullZipUrl: '',
    ...extracted,
  };
}

function createMineruCommands(context) {
  const { appPaths, appSettings, pathPolicy, fetchImpl, downloadUrlToFileImpl, dnsLookup } = context;

  return {
    cancel_mineru_cloud_parse(args) {
      return cancelMineruCloudParse(args);
    },

    async run_mineru_cloud_parse({ options }) {
      const apiBaseUrl = normalizeEndpoint(options.apiBaseUrl) || MINERU_API_BASE;

      // 只允许官方云端或本机/局域网 MinerU；否则渲染层可以把任意本地
      // 文件上传到公网攻击者主机。
      if (!isAllowedMineruEndpoint(apiBaseUrl)) {
        throw new Error(`MinerU API endpoint is not allowed: ${apiBaseUrl}`);
      }

      const usesV4BatchApi = isMineruV4BatchApiEndpoint(apiBaseUrl);
      const rawTokens = options.apiTokens || options.apiToken;
      const tokens = parseMineruTokens(rawTokens);
      if (usesV4BatchApi && tokens.length === 0) {
        throw new Error('MinerU API Token cannot be empty');
      }

      const pdfPath = options.pdfPath;
      if (!isPdf(pdfPath)) {
        throw new Error('Only PDF files can be parsed by MinerU');
      }
      // 只接受文库附件、缓存或用户通过文件对话框选过的 PDF。
      pathPolicy.assertReadAllowed(pdfPath);
      await ensureFile(pdfPath);

      const requestId = cleanString(options?.requestId);
      const requestController = new AbortController();
      if (requestId) {
        const previousController = activeMineruControllers.get(requestId);
        if (previousController && !previousController.signal.aborted) {
          previousController.abort(createAbortError(requestController.signal));
        }
        activeMineruControllers.set(requestId, requestController);
      }

      const outerSignal = options?.signal;
      const onOuterAbort = () => {
        requestController.abort(outerSignal?.reason);
      };
      if (outerSignal) {
        if (outerSignal.aborted) {
          requestController.abort(outerSignal.reason);
        } else {
          outerSignal.addEventListener('abort', onOuterAbort, { once: true });
        }
      }

      const finalizeOptions = {
        inlineIpcMaxBytes: options.inlineIpcMaxBytes,
        requestId,
      };

      try {
        throwIfAborted(requestController.signal);
        const fileName = fileNameFromPath(pdfPath);
        const dataId = `paper_reader_${now()}`;
        const fallbackExtractName = `${safeFileName(path.basename(fileName, '.pdf'))}-${hashBytes(Buffer.from(dataId)).slice(0, 8)}`;

        if (!usesV4BatchApi) {
          const localExtractDir = resolveExtractDir(
            appPaths,
            options.extractDir,
            fallbackExtractName,
            pathPolicy,
            appSettings,
          );
          const localResult = await runLocalMineruParse({
            pdfPath,
            fileName,
            dataId,
            apiBaseUrl,
            options,
            extractDir: localExtractDir,
            fetchImpl,
            dnsLookup,
            signal: requestController.signal,
          });
          return finalizeMineruParseOutput(localResult, finalizeOptions);
        }

        // 1. 读取页数与文件体积，仅官方云端判断是否触发 >200 页或 >200 MB 自动拆分
        let totalPageCount = 0;
        try {
          totalPageCount = await loadPdfSplitter().getPdfPageCount(pdfPath);
        } catch (err) {
          console.warn(`[MinerU] Failed to read page count for ${fileName}:`, err);
        }

        let fileSizeBytes = 0;
        let fileMtimeMs = 0;
        try {
          const stat = await fsp.stat(pdfPath);
          fileSizeBytes = stat.size;
          fileMtimeMs = stat.mtimeMs;
        } catch {}

        const isOfficialCloud = isOfficialMineruCloudEndpoint(apiBaseUrl);
        const maxPagesPerBatch =
          typeof options.maxPagesPerBatch === 'number' && options.maxPagesPerBatch > 0
            ? Math.floor(options.maxPagesPerBatch)
            : MAX_CLOUD_PAGES_PER_BATCH;
        const maxFileSizeBytes =
          typeof options.maxFileSizeBytes === 'number' && options.maxFileSizeBytes > 0
            ? Math.floor(options.maxFileSizeBytes)
            : MAX_CLOUD_FILE_SIZE_BYTES;
        const splitChunkPages =
          typeof options.splitChunkPages === 'number' && options.splitChunkPages > 0
            ? Math.floor(options.splitChunkPages)
            : DEFAULT_SPLIT_CHUNK_PAGES;

        const splitPlans = planMineruCloudSplits({
          totalPageCount,
          fileSizeBytes,
          isOfficialCloud,
          maxPagesPerBatch,
          maxFileSizeBytes,
          defaultSplitChunkPages: splitChunkPages,
        });

        if (Array.isArray(splitPlans) && splitPlans.length === 0) {
          throw new Error(
            `PDF 文件体积（${(fileSizeBytes / (1024 * 1024)).toFixed(1)} MB）超过 MinerU 云端单次 200 MB 限制且无法继续按页拆分，请压缩 PDF 或配置本地自建 MinerU 服务。`,
          );
        }

        // 本地端点或未超限，走原生单卷解析
        if (!splitPlans || splitPlans.length <= 1) {
          const singleExtractDir = resolveExtractDir(
            appPaths,
            options.extractDir,
            fallbackExtractName,
            pathPolicy,
            appSettings,
          );
          const singleResult = await runSingleMineruParse({
            pdfPath,
            fileName,
            dataId,
            tokens,
            apiBaseUrl,
            options,
            extractDir: singleExtractDir,
            fetchImpl,
            downloadUrlToFileImpl,
            dnsLookup,
            signal: requestController.signal,
          });
          return finalizeMineruParseOutput(singleResult, finalizeOptions);
        }

        // 2. 官方云端超限（>200 页或 >200 MB）：持久化分片断点目录与 split_manifest.json，
        //    单分片失败保留已完成分片，重跑时校验落盘产物并仅续传未完成/失败分片；
        //    最终合并成功后再清理分片目录，同时机会式清理超期（默认 7 天）废弃目录。
        const splitFingerprint = computeSplitPdfFingerprint({
          pdfPath,
          fileSizeBytes,
          mtimeMs: fileMtimeMs,
          totalPageCount,
          splitPlans,
          parseOptions: {
            enableFormula: options.enableFormula,
            enableTable: options.enableTable,
            language: options.language,
            modelVersion: options.modelVersion,
            isOcr: options.isOcr,
          },
        });
        const splitWorkDir = buildSplitCheckpointDir(
          appPaths.mineruCacheDir,
          fileName,
          splitFingerprint,
        );
        const manifestPath = path.join(splitWorkDir, SPLIT_MANIFEST_FILE_NAME);

        await pruneExpiredSplitCheckpoints(appPaths.mineruCacheDir, {
          maxAgeMs: options.splitCheckpointMaxAgeMs,
          excludeDir: splitWorkDir,
        }).catch(() => {});

        const existingManifest = await loadSplitManifest(manifestPath, splitFingerprint, splitPlans);
        let splitPdfResults = [];
        let allSplitPdfsPresent = false;
        if (existingManifest) {
          allSplitPdfsPresent = true;
          for (const entry of existingManifest.parts) {
            const validPdf = await isNonEmptyRegularFileWithin(entry.pdfPath, splitWorkDir);
            if (!validPdf) {
              allSplitPdfsPresent = false;
              break;
            }
          }
          if (allSplitPdfsPresent) {
            splitPdfResults = splitPlans.map((plan, idx) => ({
              ...plan,
              path: existingManifest.parts[idx].pdfPath,
            }));
          }
        }

        if (!allSplitPdfsPresent) {
          try {
            splitPdfResults = await loadPdfSplitter().splitPdfFiles(pdfPath, splitPlans, splitWorkDir);
          } catch (splitErr) {
            if (!existingManifest) {
              await fsp.rm(splitWorkDir, { recursive: true, force: true }).catch(() => {});
            }
            console.warn(`[MinerU] Failed to split PDF for ${fileName}, falling back to direct parse:`, splitErr);
            const singleExtractDir = resolveExtractDir(
              appPaths,
              options.extractDir,
              fallbackExtractName,
              pathPolicy,
              appSettings,
            );
            const fallbackResult = await runSingleMineruParse({
              pdfPath,
              fileName,
              dataId,
              tokens,
              apiBaseUrl,
              options,
              extractDir: singleExtractDir,
              fetchImpl,
              downloadUrlToFileImpl,
              dnsLookup,
              signal: requestController.signal,
            });
            return finalizeMineruParseOutput(fallbackResult, finalizeOptions);
          }
        }

        const initTimestamp = new Date().toISOString();
        const canonicalSourcePdfPath = canonicalizeExistingAncestor(pdfPath);
        const manifest = {
          version: 1,
          fingerprint: splitFingerprint,
          sourcePdfPath: canonicalSourcePdfPath,
          fileName,
          fileSizeBytes,
          mtimeMs: Math.floor(fileMtimeMs),
          totalPageCount,
          createdAt: existingManifest?.createdAt || initTimestamp,
          updatedAt: initTimestamp,
          parts: splitPdfResults.map((part, idx) => {
            const prev = existingManifest?.parts?.[idx];
            const defaultOutputDir = path.join(splitWorkDir, `extracted_part_${part.partIndex + 1}`);
            return {
              partIndex: part.partIndex,
              pageStart: part.startPage,
              pageEnd: part.endPage,
              pageOffset: part.pageOffset,
              pageCount: part.pageCount,
              pdfPath: part.path,
              status: prev?.status === 'done' || prev?.status === 'failed' ? prev.status : 'pending',
              outputDir: prev?.outputDir || defaultOutputDir,
              contentJsonPath: prev?.contentJsonPath ?? null,
              middleJsonPath: prev?.middleJsonPath ?? null,
              markdownPath: prev?.markdownPath ?? null,
              batchId: prev?.batchId ?? null,
              fullZipUrl: prev?.fullZipUrl ?? null,
              mineruBackend: prev?.mineruBackend,
              mineruOcrEnable: prev?.mineruOcrEnable,
              mineruVersion: prev?.mineruVersion,
              ...(prev?.error ? { error: prev.error } : {}),
              updatedAt: prev?.updatedAt || initTimestamp,
            };
          }),
        };

        const partResults = new Array(splitPdfResults.length);
        let resumedPartCount = 0;

        // 校验历史已完成分片的落盘文件是否仍完好；完好则直接跳过，缺失则退回 pending 重跑。
        for (let i = 0; i < manifest.parts.length; i += 1) {
          const entry = manifest.parts[i];
          if (entry.status === 'done') {
            const validOnDisk = await verifyCompletedSplitPartOnDisk(entry, splitWorkDir);
            if (validOnDisk) {
              resumedPartCount += 1;
              partResults[entry.partIndex] = {
                partIndex: entry.partIndex,
                startPage: entry.pageStart,
                endPage: entry.pageEnd,
                pageOffset: entry.pageOffset,
                pageCount: entry.pageCount,
                extracted: {
                  batchId: entry.batchId || `resumed_part_${entry.partIndex + 1}`,
                  fullZipUrl: entry.fullZipUrl || '',
                  mineruBackend: entry.mineruBackend,
                  mineruOcrEnable: entry.mineruOcrEnable,
                  mineruVersion: entry.mineruVersion,
                  assetRootDir: entry.outputDir,
                  contentJsonPath: entry.contentJsonPath,
                  middleJsonPath: entry.middleJsonPath,
                  markdownPath: entry.markdownPath,
                  contentJsonText: null,
                  middleJsonText: null,
                  markdownText: null,
                },
              };
            } else {
              entry.status = 'pending';
              entry.contentJsonPath = null;
              entry.middleJsonPath = null;
              entry.markdownPath = null;
              delete entry.error;
              entry.updatedAt = new Date().toISOString();
            }
          }
        }

        manifest.updatedAt = new Date().toISOString();
        await writeSplitManifestAtomic(manifestPath, manifest);

        let manifestWriteChain = Promise.resolve();
        const persistManifestUpdate = (mutator) => {
          manifestWriteChain = manifestWriteChain
            .then(async () => {
              mutator();
              manifest.updatedAt = new Date().toISOString();
              await writeSplitManifestAtomic(manifestPath, manifest);
            })
            .catch((writeErr) => {
              console.warn(`[MinerU] Failed to persist split_manifest.json for ${fileName}:`, writeErr);
            });
          return manifestWriteChain;
        };

        const pendingPartIndices = manifest.parts
          .map((entry, idx) => (entry.status === 'done' ? -1 : idx))
          .filter((idx) => idx >= 0);

        // 3. 受控并发执行未完成分卷解析（多 Key 时并发度 min(tokens.length, 2)，单卷仍保留全 Key 故障切换），
        // 共享 AbortController 确保任一分卷失败即刻中止其余分卷轮询与上传；
        // 失败时不删除 splitWorkDir（保留已完成分片与 split_manifest.json），仅在最终合并成功后清理。
        const configuredConcurrency =
          typeof options.maxSplitConcurrency === 'number' && options.maxSplitConcurrency > 0
            ? Math.floor(options.maxSplitConcurrency)
            : 2;
        const splitConcurrency = pendingPartIndices.length > 0
          ? Math.max(1, Math.min(tokens.length, configuredConcurrency, pendingPartIndices.length))
          : 0;
        const splitAbortController = new AbortController();
        const onRequestAbort = () => {
          splitAbortController.abort(requestController.signal.reason);
        };
        if (requestController.signal.aborted) {
          splitAbortController.abort(requestController.signal.reason);
        } else {
          requestController.signal.addEventListener('abort', onRequestAbort, { once: true });
        }
        let mergeSucceeded = false;
        try {
          let nextCursor = 0;
          let firstError = null;
          const worker = async () => {
            while (!firstError && !splitAbortController.signal.aborted) {
              const cursorIdx = nextCursor;
              nextCursor += 1;
              if (cursorIdx >= pendingPartIndices.length) {
                break;
              }
              const partArrayIndex = pendingPartIndices[cursorIdx];
              const part = splitPdfResults[partArrayIndex];
              const partExtractDir = path.join(splitWorkDir, `extracted_part_${part.partIndex + 1}`);
              try {
                // 清理该未完成分片历史残留目录（绝不动已完成分片目录）
                await fsp.rm(partExtractDir, { recursive: true, force: true }).catch(() => {});
                const partParsed = await runSingleMineruParse({
                  pdfPath: part.path,
                  fileName: path.basename(part.path),
                  dataId: `paper_reader_part_${part.partIndex + 1}_${now()}_${crypto.randomUUID().slice(0, 8)}`,
                  tokens,
                  apiBaseUrl,
                  options,
                  extractDir: partExtractDir,
                  fetchImpl,
                  downloadUrlToFileImpl,
                  dnsLookup,
                  signal: splitAbortController.signal,
                });

                partResults[part.partIndex] = {
                  partIndex: part.partIndex,
                  startPage: part.startPage,
                  endPage: part.endPage,
                  pageOffset: part.pageOffset,
                  pageCount: part.pageCount,
                  extracted: partParsed,
                };

                await persistManifestUpdate(() => {
                  const entry = manifest.parts[partArrayIndex];
                  entry.status = 'done';
                  entry.outputDir = partExtractDir;
                  entry.contentJsonPath = partParsed.contentJsonPath ?? null;
                  entry.middleJsonPath = partParsed.middleJsonPath ?? null;
                  entry.markdownPath = partParsed.markdownPath ?? null;
                  entry.batchId = partParsed.batchId ?? null;
                  entry.fullZipUrl = partParsed.fullZipUrl ?? null;
                  entry.mineruBackend = partParsed.mineruBackend;
                  entry.mineruOcrEnable = partParsed.mineruOcrEnable;
                  entry.mineruVersion = partParsed.mineruVersion;
                  delete entry.error;
                  entry.updatedAt = new Date().toISOString();
                });
              } catch (err) {
                const isSiblingAbort = Boolean(firstError) && splitAbortController.signal.aborted;
                if (!firstError) {
                  firstError = err;
                  splitAbortController.abort(err);
                }
                if (!isSiblingAbort) {
                  const errMessage = err instanceof Error ? err.message : String(err);
                  await persistManifestUpdate(() => {
                    const entry = manifest.parts[partArrayIndex];
                    entry.status = 'failed';
                    entry.error = errMessage;
                    entry.updatedAt = new Date().toISOString();
                  });
                }
                break;
              }
            }
          };

          if (splitConcurrency > 0) {
            await Promise.all(Array.from({ length: splitConcurrency }, () => worker()));
          }
          await manifestWriteChain;
          throwIfAborted(requestController.signal);
          if (firstError) {
            throw firstError;
          }

          const orderedPartResults = partResults.filter(Boolean);

          // 4. 产物合并（统一 content_list.json、middle.json、full.md 与 images），
          //    按路径 + 轻量摘要交付，超过 IPC 阈值时省略巨型内联 JSON 字符串。
          const finalExtractDir = resolveExtractDir(
            appPaths,
            options.extractDir,
            fallbackExtractName,
            pathPolicy,
            appSettings,
          );

          const merged = await mergeMineruParseResults(orderedPartResults, finalExtractDir, {
            inlineMaxBytes: options.inlineIpcMaxBytes,
          });
          mergeSucceeded = true;

          const layoutMetadata = orderedPartResults.find((part) =>
            part.extracted.mineruBackend !== undefined
            || part.extracted.mineruOcrEnable !== undefined
            || part.extracted.mineruVersion !== undefined,
          )?.extracted;

          return finalizeMineruParseOutput(
            {
              batchId: orderedPartResults.map((p) => p.extracted.batchId).join(','),
              dataId,
              fileName,
              state: 'done',
              fullZipUrl: orderedPartResults[0]?.extracted.fullZipUrl || '',
              isSplitMerged: true,
              splitPartCount: orderedPartResults.length,
              resumedPartCount,
              checkpointResumed: resumedPartCount > 0,
              totalPageCount,
              mineruBackend: layoutMetadata?.mineruBackend,
              mineruOcrEnable: layoutMetadata?.mineruOcrEnable,
              mineruVersion: layoutMetadata?.mineruVersion,
              ...merged,
            },
            finalizeOptions,
          );
        } finally {
          requestController.signal.removeEventListener('abort', onRequestAbort);
          if (mergeSucceeded) {
            await fsp.rm(splitWorkDir, { recursive: true, force: true }).catch(() => {});
          }
        }
      } finally {
        outerSignal?.removeEventListener('abort', onOuterAbort);
        if (requestId && activeMineruControllers.get(requestId) === requestController) {
          activeMineruControllers.delete(requestId);
        }
      }
    },
  };
}

module.exports = {
  DEFAULT_SPLIT_CHECKPOINT_MAX_AGE_MS,
  INLINE_IPC_JSON_MAX_BYTES,
  MAX_CLOUD_FILE_SIZE_BYTES,
  SPLIT_CHECKPOINT_ROOT_DIR_NAME,
  SPLIT_MANIFEST_FILE_NAME,
  activeMineruControllers,
  buildSplitCheckpointDir,
  buildSplitWorkDir,
  cancelMineruCloudParse,
  computeSplitPdfFingerprint,
  createMineruCommands,
  downloadMineruZipToTempFile,
  isAllowedMineruEndpoint,
  isMineruV4BatchApiEndpoint,
  isOfficialMineruCloudEndpoint,
  isPrivateIpv4,
  planMineruCloudSplits,
  pruneExpiredSplitCheckpoints,
  resolveExtractDir,
  validateMineruTransferUrl,
};
