const fsp = require('node:fs/promises');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { isWithinRoot } = require('../shared/pathUtils.cjs');
const { readTextLimited } = require('./httpIO.cjs');
const {
  addTranslatedPdfAttachment,
  inferTranslatedPdfVariant,
} = require('./translatedPdfAttachments.cjs');
const { resolvePrimaryPdfState } = require('./originalPdfAttachments.cjs');
const { ambiguousOriginalsError } = require('./pdfAttachmentStore.cjs');
const { invalidateAttachmentAvailability } = require('./libraryAttachmentAvailability.cjs');
const { cleanString } = require('./utils.cjs');
const { isPlainObject } = require('../../src/shared/appSettingsContract.cjs');

const RETAINPDF_API_KEY = cleanString(process.env.RETAINPDF_API_KEY) || 'retain-pdf-desktop';
const RETAINPDF_EVENT = 'paperquay://retainpdf-translation';
const RETAINPDF_DEFAULT_API_BASE = 'http://127.0.0.1:41000';
const RETAINPDF_DEFAULT_PADDLE_API_URL = 'https://paddleocr.aistudio-app.com';
const RETAINPDF_POLL_INTERVAL_MS = positiveInteger(process.env.PAPERQUAY_RETAINPDF_POLL_MS, 2500);
const RETAINPDF_HEALTH_TIMEOUT_MS = 1500;
const RETAINPDF_CAPABILITIES_TIMEOUT_MS = 8000;
const RETAINPDF_CAPABILITIES_CACHE_TTL_MS = 30000;
const RETAINPDF_CAPABILITIES_CACHE_MAX_ENTRIES = 16;
const RETAINPDF_LAUNCH_WAIT_MS = 60000;
const VALID_REASONING_EFFORTS = new Set(['disabled', 'none', 'low', 'medium', 'high']);

/** @type {Map<string, { capabilities: any; expiresAt: number }>} */
const capabilitiesCache = new Map();

/** @param {string} apiBase @param {number} [now] */
function getCachedCapabilities(apiBase, now = Date.now()) {
  const entry = capabilitiesCache.get(apiBase);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    capabilitiesCache.delete(apiBase);
    return null;
  }
  return entry.capabilities;
}

/** @param {string} apiBase @param {any} capabilities @param {number} [now] */
function setCachedCapabilities(apiBase, capabilities, now = Date.now()) {
  if (!apiBase) return;
  capabilitiesCache.delete(apiBase);
  while (capabilitiesCache.size >= RETAINPDF_CAPABILITIES_CACHE_MAX_ENTRIES) {
    const oldestKey = capabilitiesCache.keys().next().value;
    if (oldestKey === undefined) break;
    capabilitiesCache.delete(oldestKey);
  }
  capabilitiesCache.set(apiBase, {
    capabilities,
    expiresAt: now + RETAINPDF_CAPABILITIES_CACHE_TTL_MS,
  });
}

/** @param {string} [apiBase] */
function clearCapabilitiesCache(apiBase = '') {
  const key = cleanString(apiBase);
  if (key) {
    capabilitiesCache.delete(key);
    return;
  }
  capabilitiesCache.clear();
}

/** @param {unknown} value */
function normalizePaddleApiUrl(value) {
  const cleaned = cleanString(value);
  if (!cleaned) return '';
  if (cleaned.replace(/\/+$/, '').toLowerCase() === RETAINPDF_DEFAULT_PADDLE_API_URL) {
    return '';
  }
  return cleaned;
}
const RETAINPDF_REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const RETAINPDF_JOB_TIMEOUT_MS = 6 * 60 * 60 * 1000;
// starting/uploading 阶段没有可恢复的远端任务；进程崩溃或强制退出后，
// 这些记录只能标记为可重试失败，不能永远占着「已有任务在运行」。
const RETAINPDF_ORPHAN_START_TIMEOUT_MS = 10 * 60 * 1000;
const RETAINPDF_MAX_ATTACH_ATTEMPTS = 3;
const RETAINPDF_ATTACH_RETRY_DELAYS_MS = [100, 200];
const RETAINPDF_MAX_JSON_BYTES = 4 * 1024 * 1024;
const RETAINPDF_MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const RETAINPDF_ERROR_BODY_MAX_BYTES = 64 * 1024;
const RETAINPDF_MAX_JOB_ID_LENGTH = 256;

const ACTIVE_STATUSES = new Set([
  'starting',
  'uploading',
  'submitting',
  'queued',
  'running',
  'downloading',
  'attaching',
]);
const RESUME_STATUSES = new Set([
  'running',
  'queued',
  'submitting',
  'downloading',
  'attaching',
]);

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function nonNegativeInteger(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function isEncryptedRetainPdfCredential(value) {
  return typeof value === 'string' && /^safe:v1:/.test(value.trim());
}

function containsEncryptedCredential(value) {
  if (isEncryptedRetainPdfCredential(value)) return true;
  if (value && typeof value === 'object') {
    return Object.values(value).some(containsEncryptedCredential);
  }
  return false;
}

function plaintextCredential(...values) {
  return values.map(cleanString).find((value) => value && !isEncryptedRetainPdfCredential(value)) || '';
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeApiBase(value) {
  const raw = cleanString(value).replace(/\/+$/, '');
  if (!raw) {
    return '';
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '';
  }
  if (parsed.username || parsed.password) {
    return '';
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname)) {
    return '';
  }

  return `${parsed.protocol}//${parsed.host}`;
}

function retainPdfUserDataDirs() {
  const dirs = [];
  const override = cleanString(process.env.RETAINPDF_USER_DATA_DIR);
  if (override) {
    dirs.push(path.resolve(override));
  }

  const appData = cleanString(process.env.APPDATA);
  if (appData) {
    dirs.push(path.join(appData, 'retain-pdf-lite-desktop'));
    dirs.push(path.join(appData, 'RetainPDF Lite'));
    dirs.push(path.join(appData, 'retain-pdf-desktop'));
    dirs.push(path.join(appData, 'RetainPDF'));
  }

  return [...new Set(dirs)];
}

function retainPdfRuntimePortsFiles() {
  const files = [];
  const override = cleanString(process.env.RETAINPDF_RUNTIME_PORTS_FILE);
  if (override) {
    files.push(path.resolve(override));
  }
  for (const dir of retainPdfUserDataDirs()) {
    files.push(path.join(dir, 'runtime-ports.json'));
  }
  return [...new Set(files)];
}

function retainPdfDesktopConfigFiles() {
  const files = [];
  const override = cleanString(process.env.RETAINPDF_DESKTOP_CONFIG_FILE);
  if (override) {
    files.push(path.resolve(override));
  }
  for (const dir of retainPdfUserDataDirs()) {
    files.push(path.join(dir, 'desktop-config.json'));
  }
  return [...new Set(files)];
}

function findRetainPdfExecutable() {
  const candidates = [];
  const envPath = cleanString(process.env.RETAINPDF_EXE);
  if (envPath) {
    candidates.push(path.resolve(envPath));
  }

  const localAppData = cleanString(process.env.LOCALAPPDATA);
  const programFiles = cleanString(process.env.ProgramFiles);
  const programFilesX86 = cleanString(process.env['ProgramFiles(x86)']);

  const appNames = ['RetainPDF Lite', 'retain-pdf-lite-desktop', 'RetainPDF', 'retain-pdf-desktop'];
  if (localAppData) {
    for (const name of appNames) {
      candidates.push(path.join(localAppData, 'Programs', name, `${name}.exe`));
    }
  }
  for (const root of [programFiles, programFilesX86].filter(Boolean)) {
    for (const name of appNames) {
      candidates.push(path.join(root, name, `${name}.exe`));
    }
  }

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? '';
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readRuntimePortsMetadata() {
  /** @type {Map<string, { appVersion: string; mcpCompatible: boolean }>} */
  const metadataByBase = new Map();
  const bases = [];
  const envBase = normalizeApiBase(process.env.RETAINPDF_API_BASE);
  if (envBase) {
    bases.push(envBase);
  }

  for (const filePath of retainPdfRuntimePortsFiles()) {
    const payload = await readJsonFile(filePath);
    if (!payload || typeof payload !== 'object') continue;
    const appVersion = cleanString(payload.app_version ?? payload.appVersion);
    const mcpCompatible = payload.mcp_compatible === true || payload.mcpCompatible === true;
    const matchedBases = [];
    const fileBase = normalizeApiBase(payload.api_base);
    if (fileBase) {
      bases.push(fileBase);
      matchedBases.push(fileBase);
    }
    const port = positiveInteger(payload.api_port, 0);
    if (port > 0 && port < 65536) {
      const portBase = `http://127.0.0.1:${port}`;
      bases.push(portBase);
      matchedBases.push(portBase);
    }
    for (const base of matchedBases) {
      if (!metadataByBase.has(base)) {
        metadataByBase.set(base, { appVersion, mcpCompatible });
      }
    }
  }

  bases.push(RETAINPDF_DEFAULT_API_BASE);
  return { bases: [...new Set(bases)], metadataByBase };
}

/**
 * @template T
 * @param {string} url
 * @param {RequestInit} [options]
 * @param {number} [timeoutMs]
 * @param {(response: Response) => Promise<T>} [consume]
 */
async function withFetchTimeout(url, options = {}, timeoutMs = RETAINPDF_REQUEST_TIMEOUT_MS, consume) {
  const { signal: externalSignal, ...fetchOptions } = options ?? {};
  if (externalSignal?.aborted) {
    throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
  }
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  let response;
  try {
    response = await fetch(url, { ...fetchOptions, signal: controller.signal });
    if (typeof consume === 'function') {
      return await consume(response);
    }
    return /** @type {any} */ (response);
  } catch (error) {
    await response?.body?.cancel?.().catch(() => {});
    if (externalSignal?.aborted) {
      throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
    }
    if (timedOut || error?.name === 'AbortError' || controller.signal.aborted) {
      throw Object.assign(new Error('RetainPDF request timed out'), { code: 'RETAINPDF_TIMEOUT' });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/** @param {string} value */
function hasControlCharacters(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** @param {unknown} jobId */
function isValidRetainPdfJobId(jobId) {
  const cleaned = cleanString(jobId);
  if (!cleaned || cleaned.length > RETAINPDF_MAX_JOB_ID_LENGTH) return false;
  if (cleaned === '.' || cleaned.includes('..') || cleaned.includes('/') || cleaned.includes('\\')) {
    return false;
  }
  return !hasControlCharacters(cleaned);
}

/** @param {unknown} jobId */
function assertValidRetainPdfJobId(jobId) {
  const cleaned = cleanString(jobId);
  if (!cleaned) {
    throw new Error('RetainPDF 任务缺少 job_id');
  }
  if (!isValidRetainPdfJobId(cleaned)) {
    throw new Error('RetainPDF job_id 包含非法字符或路径片段');
  }
  return cleaned;
}

/**
 * Derive a deterministic, filesystem-safe 24-hex token for a RetainPDF job ID.
 * @param {unknown} jobId
 * @returns {string}
 */
function safeJobFileToken(jobId) {
  const cleaned = cleanString(jobId);
  if (!cleaned) {
    throw new Error('RetainPDF 任务缺少 job_id');
  }
  return crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 24);
}

/**
 * Derive a filesystem-safe 16-hex token for a RetainPDF run token.
 * @param {unknown} runToken
 * @returns {string}
 */
function safeRunFileToken(runToken) {
  const cleaned = cleanString(runToken);
  if (!cleaned) return '';
  return crypto.createHash('sha256').update(cleaned).digest('hex').slice(0, 16);
}

/**
 * Check that `candidatePath` resolves strictly inside `rootDir` (never equal to
 * `rootDir` itself and never escaping via relative segments).
 * @param {unknown} candidatePath
 * @param {string} rootDir
 * @returns {boolean}
 */
function isStrictlyWithinDir(candidatePath, rootDir) {
  const cleaned = cleanString(candidatePath);
  if (!cleaned || !cleanString(rootDir)) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(cleaned);
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return (
    isWithinRoot(resolvedTarget, resolvedRoot)
    && Boolean(relative)
    && relative !== '.'
    && !relative.startsWith('..')
    && !path.isAbsolute(relative)
  );
}

/**
 * Build a RetainPDF download destination path inside `downloadDir` using hashed
 * tokens (incorporating `runToken` when provided so in-place retries of the same
 * remote `jobId` never collide on temp files) and assert strict directory containment.
 * @param {string} downloadDir
 * @param {unknown} jobId
 * @param {string} [variant]
 * @param {string} [runToken]
 * @returns {string}
 */
function resolveRetainPdfDownloadPath(downloadDir, jobId, variant = '', runToken = '') {
  const token = safeJobFileToken(jobId);
  const safeVariant = cleanString(variant);
  if (safeVariant && !/^[a-z0-9-]+$/i.test(safeVariant)) {
    throw new Error(`Invalid RetainPDF download variant: ${safeVariant}`);
  }
  const runHash = safeRunFileToken(runToken);
  const parts = ['retainpdf', token];
  if (runHash) parts.push(runHash);
  if (safeVariant) parts.push(safeVariant);
  const fileName = `${parts.join('-')}.pdf`;
  const resolvedRoot = path.resolve(downloadDir);
  const destinationPath = path.resolve(resolvedRoot, fileName);
  if (!isStrictlyWithinDir(destinationPath, resolvedRoot)) {
    throw new Error('RetainPDF 下载路径越界，已拒绝写入');
  }
  return destinationPath;
}

/** @param {any} error */
function isPaperConflictError(error) {
  if (!error || error.code === 'PDF_SOURCE_CHANGED' || error.sourceChanged === true) {
    return false;
  }
  if (error.code === 'PAPER_CONFLICT') {
    return true;
  }
  const message = cleanString(error.message);
  return message.includes('PAPER_CONFLICT') || /expected updatedAt/i.test(message);
}

/**
 * @param {string} url
 * @param {{ method?: string; headers?: Record<string, string>; body?: any; maxResponseBytes?: number; maxBytes?: number; [key: string]: any }} [options]
 * @param {number} [timeoutMs]
 */
async function requestJson(url, options = {}, timeoutMs = RETAINPDF_REQUEST_TIMEOUT_MS) {
  const { maxResponseBytes, maxBytes, ...fetchOptions } = options ?? {};
  const responseLimit = positiveInteger(maxResponseBytes ?? maxBytes, RETAINPDF_MAX_JSON_BYTES);
  const { response, text } = await withFetchTimeout(
    url,
    {
      ...fetchOptions,
      headers: {
        'X-API-Key': RETAINPDF_API_KEY,
        ...(fetchOptions.headers ?? {}),
      },
    },
    timeoutMs,
    async (res) => ({
      response: res,
      text: await readTextLimited(res, 'RetainPDF JSON', responseLimit),
    }),
  );
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  const code = payload?.code;
  if (!response.ok || (code !== undefined && code !== null && code !== 0 && code !== '0')) {
    const message = cleanString(payload?.message) || cleanString(payload?.error?.message) || response.statusText;
    const errorCode = payload?.error?.code ?? payload?.code ?? payload?.reason;
    const error = Object.assign(new Error(`RetainPDF HTTP ${response.status}${errorCode ? ` (${errorCode})` : ''}: ${message || 'request failed'}`), {
      status: response.status,
      errorCode,
      payload,
    });
    throw error;
  }

  return payload?.data ?? payload;
}

/**
 * @param {string} apiBase
 * @param {{ bypassCache?: boolean; healthTimeoutMs?: number; capabilitiesTimeoutMs?: number }} [options]
 */
async function probeRetainPdf(apiBase, options = {}) {
  const {
    bypassCache = false,
    healthTimeoutMs = RETAINPDF_HEALTH_TIMEOUT_MS,
    capabilitiesTimeoutMs = RETAINPDF_CAPABILITIES_TIMEOUT_MS,
  } = options ?? {};
  const result = {
    reachable: false, healthy: false, degraded: false, status: '',
    db: null, queueDepth: null, runningJobs: null, isFullApi: false,
    capabilities: null, simpleService: false, capabilitiesTimedOut: false, capabilitiesError: '',
  };
  try {
    const health = await requestJson(`${apiBase}/health`, {}, healthTimeoutMs);
    result.status = cleanString(health?.status);
    result.reachable = ['up', 'degraded'].includes(result.status);
    result.healthy = result.status === 'up';
    result.degraded = result.status === 'degraded';
    result.db = health?.db ?? null;
    result.queueDepth = health?.queue_depth ?? null;
    result.runningJobs = health?.running_jobs ?? null;
  } catch {
    clearCapabilitiesCache(apiBase);
    return result;
  }
  if (!result.reachable) {
    clearCapabilitiesCache(apiBase);
    return result;
  }
  if (!bypassCache) {
    const cached = getCachedCapabilities(apiBase);
    if (cached) {
      result.capabilities = cached;
      result.isFullApi = true;
      return result;
    }
  }
  try {
    const capabilities = await requestJson(`${apiBase}/api/v1/capabilities`, {}, capabilitiesTimeoutMs);
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
      throw Object.assign(new Error('RetainPDF capabilities returned invalid JSON payload'), {
        code: 'RETAINPDF_INVALID_CAPABILITIES',
      });
    }
    result.capabilities = capabilities;
    result.isFullApi = true;
    setCachedCapabilities(apiBase, capabilities);
  } catch (error) {
    clearCapabilitiesCache(apiBase);
    const status = Number(error?.status);
    result.capabilitiesError = error instanceof Error ? error.message : String(error);
    if (status === 404 || status === 405) {
      // A healthy simple service (42000) is not the full jobs API.
      result.simpleService = true;
    } else if (error?.code === 'RETAINPDF_TIMEOUT' || /timed out/i.test(result.capabilitiesError)) {
      result.capabilitiesTimedOut = true;
    }
  }
  return result;
}

/** @param {{ bypassCache?: boolean; healthTimeoutMs?: number; capabilitiesTimeoutMs?: number }} [options] */
async function detectRetainPdf(options = {}) {
  const executablePath = findRetainPdfExecutable();
  const { bases, metadataByBase } = await readRuntimePortsMetadata();
  let timedOutCandidate = null;
  for (const apiBase of bases) {
    const probe = await probeRetainPdf(apiBase, options);
    const runtimeMeta = metadataByBase.get(apiBase) ?? { appVersion: '', mcpCompatible: false };
    const appVersion = runtimeMeta.appVersion || cleanString(probe.capabilities?.app_version ?? probe.capabilities?.version);
    const mcpCompatible = runtimeMeta.mcpCompatible;
    if (probe.reachable && probe.isFullApi) {
      return {
        ...probe,
        running: true,
        apiBase,
        executablePath,
        appVersion,
        mcpCompatible,
      };
    }
    if (probe.reachable && probe.capabilitiesTimedOut && !timedOutCandidate) {
      timedOutCandidate = {
        ...probe,
        running: false,
        apiBase,
        executablePath,
        appVersion,
        mcpCompatible,
      };
    }
  }
  if (timedOutCandidate) {
    return timedOutCandidate;
  }
  return {
    running: false,
    apiBase: '',
    executablePath,
    degraded: false,
    status: '',
    capabilities: null,
    simpleService: false,
    capabilitiesTimedOut: false,
    capabilitiesError: '',
    appVersion: '',
    mcpCompatible: false,
  };
}

async function waitForRetainPdf(timeoutMs = RETAINPDF_LAUNCH_WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const detected = await detectRetainPdf({ bypassCache: true });
    if (detected.running) {
      return detected;
    }
    await delay(1000);
  }
  return detectRetainPdf({ bypassCache: true });
}

/**
 * @param {{
 *   spawnFn?: typeof spawn;
 *   detectFn?: () => Promise<{ running: boolean; apiBase?: string; executablePath?: string; capabilitiesTimedOut?: boolean; [key: string]: any }>;
 *   waitFn?: () => Promise<{ running: boolean; apiBase?: string; executablePath?: string; [key: string]: any }>;
 * }} [options]
 */
async function ensureRetainPdfRunning({ spawnFn = spawn, detectFn = detectRetainPdf, waitFn = waitForRetainPdf } = {}) {
  const detected = await detectFn();
  if (detected.running) {
    return detected;
  }
  if (detected.capabilitiesTimedOut) {
    // Service answered /health but /capabilities timed out during cold start: wait rather than spawning a duplicate instance.
    const waited = await waitFn();
    if (waited?.running) {
      return waited;
    }
    throw new Error('RetainPDF 服务正在启动但能力探测超时，请稍后重试');
  }
  if (!detected.executablePath) {
    throw new Error('未找到本机安装的 RetainPDF，请先安装或设置 RETAINPDF_EXE');
  }

  let spawnError = null;
  let child;
  try {
    child = spawnFn(detected.executablePath, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
  } catch (error) {
    throw new Error(`启动 RetainPDF 失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const spawnFailure = new Promise((_resolve, reject) => {
    child?.on?.('error', (error) => {
      spawnError = error;
      reject(new Error(`启动 RetainPDF 失败：${error instanceof Error ? error.message : String(error)}`));
    });
  });
  // 防止 waitFn 提前结束或抛出时 spawnFailure 成为未处理拒绝。
  spawnFailure.catch(() => {});
  child?.unref?.();

  // 让出微任务/I/O tick，立刻捕获 ENOENT/EACCES 等同步或近同步启动失败，避免白等 30 秒且防止主进程未捕获崩溃。
  await new Promise((resolve) => setImmediate(resolve));
  if (spawnError) {
    const err = /** @type {any} */ (spawnError);
    throw new Error(`启动 RetainPDF 失败：${err instanceof Error ? err.message : String(err)}`);
  }

  const launched = await Promise.race([waitFn(), spawnFailure]);
  if (!launched?.running) {
    throw new Error('已尝试启动 RetainPDF，但本地服务未在限定时间内就绪，请手动启动后重试');
  }
  return launched;
}

async function readRetainPdfDesktopConfig() {
  for (const filePath of retainPdfDesktopConfigFiles()) {
    const raw = await readJsonFile(filePath);
    if (raw && typeof raw === 'object') {
      return { configPath: filePath, raw };
    }
  }
  throw new Error('未找到 RetainPDF 桌面配置，请先启动 RetainPDF 并完成 OCR 与翻译模型设置');
}

/** @param {any} capabilities */
function syntheticDesktopConfigFromCapabilities(capabilities) {
  if (capabilities?.supports_desktop_credential_ref !== true) {
    return null;
  }
  const defaults = isPlainObject(capabilities?.defaults) ? capabilities.defaults : {};
  const desktopCreds = isPlainObject(capabilities?.desktop_credentials) ? capabilities.desktop_credentials : {};
  const rawProvider = cleanString(defaults.ocr_provider ?? defaults.ocrProvider).toLowerCase();
  let ocrProvider = rawProvider === 'mineru' ? 'mineru' : rawProvider === 'paddle' ? 'paddle' : '';
  if (!ocrProvider) {
    ocrProvider = desktopCreds.has_mineru_token === true && desktopCreds.has_paddle_token !== true
      ? 'mineru'
      : 'paddle';
  }
  const model = cleanString(defaults.translation_model ?? defaults.translationModel);
  const baseUrl = cleanString(defaults.translation_base_url ?? defaults.translationBaseUrl);
  const renderEngine = cleanString(defaults.render_engine ?? defaults.renderEngine);
  return {
    ocrProvider,
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(renderEngine ? { renderConfig: { engine: renderEngine } } : {}),
  };
}

/** @param {any} detected */
async function loadRetainPdfDesktopConfig(detected) {
  try {
    return await readRetainPdfDesktopConfig();
  } catch (error) {
    if (detected?.running && detected?.capabilities?.supports_desktop_credential_ref === true) {
      const syntheticRaw = syntheticDesktopConfigFromCapabilities(detected.capabilities);
      if (syntheticRaw) {
        return { configPath: '', raw: syntheticRaw, fromCapabilitiesDefaults: true };
      }
    }
    throw error;
  }
}

/** @param {unknown} obj @returns {Record<string, any>} */
function stripNestedConfigContainers(obj) {
  if (!isPlainObject(obj)) return {};
  /** @type {Record<string, any>} */
  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'options' || key === 'translationOptions' || key === 'renderConfig') continue;
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/** @param {any} raw @param {{ capabilities?: any; secrets?: Record<string, any>; env?: NodeJS.ProcessEnv; pendingCredentialRefCheck?: boolean }} [options] */
function normalizeRetainPdfDesktopConfig(raw, {
  capabilities = null, secrets = {}, env = process.env, pendingCredentialRefCheck = false,
} = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const provider = source.ocrProvider === 'mineru' ? 'mineru' : 'paddle';
  const ocrOptions = source.ocrOptions && typeof source.ocrOptions === 'object'
    ? source.ocrOptions
    : {};
  const providerOptions = ocrOptions[provider] && typeof ocrOptions[provider] === 'object'
    ? ocrOptions[provider]
    : {};
  const developerConfig = isPlainObject(source.developerConfig) ? source.developerConfig : {};
  const topLevelTranslationOptions = isPlainObject(source.translationOptions) ? source.translationOptions : {};
  const taskOptions = {
    ...stripNestedConfigContainers(developerConfig),
    ...stripNestedConfigContainers(topLevelTranslationOptions),
  };

  const desktopToken = provider === 'paddle' ? source.paddleToken : source.mineruToken;
  const desktopKey = source.modelApiKey;
  const desktopCredentials = capabilities?.desktop_credentials;
  const resolveCredential = (value, available, reference, expectedReference, fallbacks) => {
    const plain = plaintextCredential(value);
    if (plain) return { value: plain, reference: '' };
    if (capabilities?.supports_desktop_credential_ref === true && available === true) {
      return { value: '', reference: reference === expectedReference ? reference : expectedReference };
    }
    return { value: plaintextCredential(...fallbacks), reference: '' };
  };
  const ocrCredential = resolveCredential(
    desktopToken, desktopCredentials?.[`has_${provider}_token`], desktopCredentials?.ocr_env_refs?.[provider],
    provider === 'paddle' ? 'env:RETAIN_PADDLE_API_TOKEN' : 'env:RETAIN_MINERU_API_TOKEN',
    [provider === 'paddle' ? secrets.retainPdfPaddleToken : secrets.retainPdfMineruToken,
      ...(provider === 'mineru' ? [cleanString(secrets.mineruApiToken).split(/[\s,;]+/)[0]] : []),
      provider === 'paddle' ? env.RETAINPDF_PADDLE_TOKEN : env.RETAINPDF_MINERU_TOKEN, env.RETAINPDF_OCR_TOKEN],
  );
  const translationCredential = resolveCredential(
    desktopKey, desktopCredentials?.has_translation_api_key, desktopCredentials?.translation_env_ref,
    'env:RETAIN_TRANSLATION_API_KEY', [secrets.retainPdfTranslationApiKey, env.RETAINPDF_TRANSLATION_API_KEY],
  );
  const token = ocrCredential.value;
  const model = cleanString(taskOptions.model) || cleanString(source.model) || 'deepseek-flash';
  const baseUrl = cleanString(taskOptions.baseUrl) || cleanString(source.baseUrl) || 'https://api.deepseek.com/v1';
  const url = cleanString(taskOptions.url) || cleanString(source.url);
  const apiKey = translationCredential.value;

  const ocr = provider === 'paddle'
    ? {
        provider,
        paddle_token: token,
        model_version: 'vlm',
        language: 'ch',
        paddle_api_url: normalizePaddleApiUrl(providerOptions.paddleApiUrl),
        paddle_model: cleanString(providerOptions.paddleModel) || 'PaddleOCR-VL-1.6',
      }
    : {
        provider,
        mineru_token: token,
        model_version: cleanString(providerOptions.modelVersion) || 'vlm',
        language: cleanString(providerOptions.language) || 'ch',
        disable_formula: Boolean(providerOptions.disableFormula),
        disable_table: Boolean(providerOptions.disableTable),
      };

  if (ocrCredential.reference) ocr.credential_ref = ocrCredential.reference;
  const ocrTopLevel = new Set([
    'paddleToken', 'mineruToken', 'paddleApiUrl', 'paddleModel', 'modelVersion', 'language',
    'disableFormula', 'disableTable', 'isOcr', 'noCache', 'cacheTolerance', 'extraFormats',
    'pollInterval', 'pollTimeout', 'options', 'provider', 'credential_ref',
    'paddle_token', 'mineru_token', 'paddle_api_url', 'paddle_model', 'model_version',
    'disable_formula', 'disable_table', 'is_ocr', 'no_cache', 'cache_tolerance',
    'extra_formats', 'poll_interval', 'poll_timeout', 'page_ranges', 'data_id',
  ]);
  const reserved = new Set(['command', 'raw_provider', 'credential', 'token', 'api_key']);
  const scrubOptions = (options) => Object.fromEntries(Object.entries(options ?? {}).filter(([key, value]) => (
    !reserved.has(key.toLowerCase()) && !containsEncryptedCredential(value)
  )));
  ocr.options = scrubOptions({
    ...Object.fromEntries(Object.entries(providerOptions).filter(([key]) => !ocrTopLevel.has(key))),
    ...(providerOptions.options ?? {}),
  });
  if (provider === 'mineru') {
    for (const [camel, snake] of [
      ['isOcr', 'is_ocr'], ['noCache', 'no_cache'], ['cacheTolerance', 'cache_tolerance'],
      ['pollInterval', 'poll_interval'], ['pollTimeout', 'poll_timeout'],
    ]) {
      const value = providerOptions[camel] ?? providerOptions[snake];
      if (value !== undefined && value !== null) ocr[snake] = value;
    }
  }

  const rawTranslationMode = cleanString(taskOptions.translationMode);
  const translationMode = !rawTranslationMode || rawTranslationMode.toLowerCase() === 'precise'
    ? 'sci'
    : rawTranslationMode;
  const translation = {
    mode: translationMode,
    math_mode: cleanString(taskOptions.mathMode) || 'direct_typst',
    model,
    base_url: baseUrl,
    api_key: apiKey,
    workers: nonNegativeInteger(taskOptions.workers, 0),
    batch_size: positiveInteger(taskOptions.batchSize, 1),
    classify_batch_size: positiveInteger(taskOptions.classifyBatchSize, 12),
    rule_profile_name: cleanString(taskOptions.ruleProfileName ?? taskOptions.rule_profile_name) || 'general_sci',
    custom_rules_text: cleanString(taskOptions.customRulesText),
    glossary_id: cleanString(taskOptions.glossaryId || taskOptions.glossary_id),
    glossary_entries: [],
    skip_title_translation: taskOptions.translateTitles === false,
  };
  if (translationCredential.reference) translation.credential_ref = translationCredential.reference;
  for (const [camel, snake] of [['contextMode', 'context_mode'], ['glossaryMode', 'glossary_mode'], ['memoryMode', 'memory_mode']]) {
    const value = cleanString(taskOptions[camel] ?? taskOptions[snake]).toLowerCase();
    if (value) translation[snake] = ({ none: 'off', full: 'all' })[value] ?? value;
  }

  const knownEngineKeys = [
    'engine', 'agent_structure', 'read_first', 'review', 'tables', 'toc', 'toc_context',
    'repair_profile', 'stream', 'allow_partial_export',
  ];
  const applyKnownEngineOptions = (target, optionsSource) => {
    if (!isPlainObject(optionsSource)) return;
    for (const key of knownEngineKeys) {
      const camel = key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
      const value = optionsSource[key] ?? optionsSource[camel];
      if (value !== undefined && value !== null) target[key] = value;
    }
  };
  translation.options = {};
  if (isPlainObject(developerConfig.options)) {
    Object.assign(translation.options, developerConfig.options);
  }
  applyKnownEngineOptions(translation.options, developerConfig);
  applyKnownEngineOptions(translation.options, topLevelTranslationOptions);
  if (isPlainObject(topLevelTranslationOptions.options)) {
    Object.assign(translation.options, topLevelTranslationOptions.options);
    applyKnownEngineOptions(translation.options, topLevelTranslationOptions.options);
  }
  applyKnownEngineOptions(translation.options, developerConfig.translationOptions);
  if (typeof translation.options.toc_context === 'string' && translation.options.toc_context.trim().toLowerCase() === 'rules') {
    translation.options.toc_context = 'off';
  }

  if (url) {
    translation.url = url;
  }
  const temperature = finiteNumber(taskOptions.temperature);
  if (temperature !== null) {
    translation.temperature = temperature;
  }
  const topP = finiteNumber(taskOptions.topP);
  if (topP !== null) {
    translation.top_p = topP;
  }
  const legacyTimeout = finiteNumber(taskOptions.timeoutSeconds);
  const timeoutSeconds = finiteNumber(taskOptions.translationTimeoutSeconds
    ?? (legacyTimeout !== null && legacyTimeout <= 300 ? legacyTimeout : undefined));
  if (timeoutSeconds !== null && timeoutSeconds > 0) {
    translation.timeout_seconds = Math.floor(timeoutSeconds);
  }
  const maxRetries = finiteNumber(taskOptions.maxRetries);
  if (maxRetries !== null && maxRetries >= 0) {
    translation.max_retries = Math.floor(maxRetries);
  }
  const reasoningEffort = cleanString(taskOptions.reasoningEffort).toLowerCase();
  if (VALID_REASONING_EFFORTS.has(reasoningEffort)) {
    translation.reasoning_effort = reasoningEffort;
  }

  const processTimeoutSeconds = taskOptions.processTimeoutSeconds
    ?? (legacyTimeout !== null && legacyTimeout > 300 ? legacyTimeout : undefined);
  const defaultProcessTimeoutSeconds = capabilities?.supports_desktop_credential_ref === true ? 1800 : 7200;
  const renderConfig = source.renderConfig ?? developerConfig.renderConfig ?? source.renderOptions ?? {};
  const renderNumber = (value) => (
    typeof value === 'number' || (typeof value === 'string' && value.trim())
      ? finiteNumber(value)
      : null
  );
  const engine = cleanString(renderConfig.engine).toLowerCase();
  const render = {
    engine: engine === 'rpr' ? 'rpr_fit' : ['typst', 'rpr_fit'].includes(engine) ? engine : 'typst',
    render_mode: cleanString(renderConfig.renderMode ?? renderConfig.render_mode) || 'auto',
    compile_workers: nonNegativeInteger(renderNumber(renderConfig.compileWorkers ?? renderConfig.compile_workers ?? taskOptions.compileWorkers), 0),
  };
  for (const key of [
    'typst_font_family', 'font_unify_mode', 'source_cleanup_strategy', 'translated_pdf_name',
    'pdf_compress_dpi', 'body_font_size_factor', 'body_leading_factor',
    'inner_bbox_shrink_x', 'inner_bbox_shrink_y', 'inner_bbox_dense_shrink_x', 'inner_bbox_dense_shrink_y',
    'toc_mode', 'symbol_replace', 'rpr_font_weight',
  ]) {
    const camel = key.replace(/_([a-z])/g, (_match, letter) => letter.toUpperCase());
    const value = renderConfig[camel] ?? renderConfig[key];
    if (value === undefined || value === null || value === '') continue;
    if (key === 'symbol_replace') {
      if (typeof value === 'boolean') render[key] = value;
    } else if (['typst_font_family', 'font_unify_mode', 'source_cleanup_strategy', 'translated_pdf_name', 'toc_mode'].includes(key)) {
      if (typeof value === 'string' && value.trim()) render[key] = value.trim();
    } else {
      const number = renderNumber(value);
      if (number === null) continue;
      if (key === 'rpr_font_weight') {
        const weight = Math.floor(number);
        if (weight === 300 || weight === 400) render[key] = weight;
      } else if (key === 'pdf_compress_dpi') {
        const dpi = Math.floor(number);
        if (number >= 0 && Number.isSafeInteger(dpi)) render[key] = dpi;
      } else if (key === 'body_font_size_factor' || key === 'body_leading_factor') {
        if (number > 0) render[key] = number;
      } else if (number >= 0) {
        render[key] = number;
      }
    }
  }

  const missing = [];
  const encryptedMissing = [];
  if (!token && !ocrCredential.reference) {
    const label = provider === 'paddle' ? 'PaddleOCR Token' : 'MinerU Token';
    missing.push(isEncryptedRetainPdfCredential(desktopToken) ? `${label}（RetainPDF 凭证已加密，请升级 RetainPDF 或在 PaperQuay 设置填写覆盖凭证）` : label);
    encryptedMissing.push(isEncryptedRetainPdfCredential(desktopToken));
  }
  if (!apiKey && !translationCredential.reference) {
    missing.push(isEncryptedRetainPdfCredential(desktopKey) ? '模型 API Key（RetainPDF 凭证已加密，请升级 RetainPDF 或在 PaperQuay 设置填写覆盖凭证）' : '模型 API Key');
    encryptedMissing.push(isEncryptedRetainPdfCredential(desktopKey));
  }
  return {
    provider, model, baseUrl: url || baseUrl,
    ready: missing.length === 0, missing,
    credentialEncryptedInRetainPdf: isEncryptedRetainPdfCredential(desktopToken) || isEncryptedRetainPdfCredential(desktopKey),
    pendingCredentialRefCheck: pendingCredentialRefCheck && missing.length > 0 && encryptedMissing.every(Boolean),
    ocr, translation, render,
    runtime: { timeout_seconds: positiveInteger(processTimeoutSeconds, defaultProcessTimeoutSeconds) },
  };
}

function publicRetainPdfConfig(config, configPath = '') {
  if (!config) {
    return null;
  }
  let displayBaseUrl = '';
  try {
    const parsed = new URL(config.baseUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    displayBaseUrl = parsed.toString().replace(/\/$/, '');
  } catch {}
  return {
    provider: config.provider,
    model: config.model,
    baseUrl: displayBaseUrl,
    ready: config.ready,
    missing: config.missing,
    configPath,
    credentialEncryptedInRetainPdf: config.credentialEncryptedInRetainPdf,
    pendingCredentialRefCheck: config.pendingCredentialRefCheck,
  };
}

function buildRetainPdfJobPayload(config, uploadId) {
  if (containsEncryptedCredential([config?.ocr, config?.translation, config?.render, config?.runtime, uploadId])) {
    throw Object.assign(new Error('RetainPDF encrypted_credential_rejected：凭证已加密，请升级 RetainPDF 或在 PaperQuay 设置填写覆盖凭证'), {
      errorCode: 'encrypted_credential_rejected',
    });
  }
  if (!config?.ready) {
    throw new Error(`RetainPDF 配置不完整：${(config?.missing ?? []).join('、') || '未知配置'}`);
  }
  const source = cleanString(uploadId);
  if (!source) {
    throw new Error('RetainPDF upload_id is required');
  }

  return {
    workflow: 'book',
    source: { upload_id: source },
    ocr: { ...config.ocr, page_ranges: '' },
    translation: { ...config.translation },
    render: { ...config.render },
    runtime: { ...(config.runtime ?? { timeout_seconds: 7200 }) },
  };
}

function extractRetainPdfProgress(payload) {
  const data = payload?.data ?? payload ?? {};
  const snapshot = data.stage_snapshot ?? data.stageSnapshot ?? {};
  const progressValue = snapshot.progress ?? data.progress ?? null;
  const progress = progressValue && typeof progressValue === 'object'
    ? {
        current: finiteNumber(progressValue.current),
        total: finiteNumber(progressValue.total),
        percent: finiteNumber(progressValue.percent),
      }
    : null;
  const failure = data.failure ?? data.failure_diagnostic ?? {};
  const status = cleanString(data.status).toLowerCase();
  const failureSummary = cleanString(failure.summary ?? failure.root_cause);

  return {
    jobId: cleanString(data.job_id ?? data.jobId),
    status,
    stage: cleanString(snapshot.stage ?? data.stage),
    stageDetail: cleanString(
      snapshot.stage_detail
      ?? snapshot.stageDetail
      ?? data.stage_detail
      ?? data.stageDetail
      ?? data.message,
    ),
    progress,
    error: failureSummary || (isTerminalFailure(status) ? cleanString(data.error ?? data.message) : ''),
    ...failureDiagnostics(failure),
  };
}

/** @returns {{failureCode?: string; failedStage?: string; failureCategory?: string; retryable?: boolean; suggestion?: string}} */
function failureDiagnostics(failure) {
  const diagnostic = {};
  for (const [camel, snake] of [
    ['failureCode', 'failure_code'], ['failedStage', 'failed_stage'],
    ['failureCategory', 'failure_category'], ['retryable', 'retryable'], ['suggestion', 'suggestion'],
  ]) {
    const value = failure[camel] ?? failure[snake];
    if (value !== undefined && value !== null) diagnostic[camel] = value;
  }
  return diagnostic;
}

function isTerminalSuccess(status) {
  return ['succeeded', 'success', 'finished', 'completed'].includes(status);
}

function isTerminalFailure(status) {
  return ['failed', 'error'].includes(status);
}

function isTerminalCanceled(status) {
  return ['canceled', 'cancelled'].includes(status);
}

function isActiveStatus(status) {
  return ACTIVE_STATUSES.has(status);
}

/**
 * active 记录是否已经失去推进者：
 * - starting/uploading/submitting 没有可恢复的远端任务，10 分钟没有更新即视为孤儿；
 * - running/queued/downloading/attaching 以 6 小时任务超时为准。
 */
function isStaleActiveRecord(record, at = Date.now()) {
  if (!isActiveStatus(record?.status)) return false;
  const updatedAt = Number(record.updatedAt) || Number(record.createdAt) || 0;
  const age = at - updatedAt;

  if (['starting', 'uploading', 'submitting'].includes(record.status)) {
    return updatedAt === 0 || age >= RETAINPDF_ORPHAN_START_TIMEOUT_MS;
  }

  return updatedAt === 0 || age >= RETAINPDF_JOB_TIMEOUT_MS;
}

function findPaperPdfPath(paper) {
  const attachment = (paper?.attachments ?? []).find((item) => (
    item?.kind === 'pdf' && (paper.primaryAttachmentId === undefined || item.id === paper.primaryAttachmentId)
    && cleanString(item.storedPath)
    && item.missing !== true
  ));
  return attachment ? cleanString(attachment.storedPath) : '';
}

function publicJobRecord(record) {
  return {
    paperId: record.paperId,
    paperTitle: record.paperTitle,
    jobId: record.jobId,
    runToken: cleanString(record.runToken),
    status: record.status,
    stage: record.stage,
    stageDetail: record.stageDetail,
    progress: record.progress,
    error: record.error,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    attachmentId: record.attachmentId,
    sideBySideAttachmentId: cleanString(record.sideBySideAttachmentId),
    pageCountMismatch: record.pageCountMismatch,
    ...failureDiagnostics(record),
  };
}

const electronRuntime = require('../shared/electronRuntime.cjs');

function broadcastRetainPdfEvent(payload) {
  const electron = electronRuntime.getElectronModule();
  if (!electron?.BrowserWindow) {
    return;
  }
  try {
    for (const window of electron.BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send('paperquay:event', RETAINPDF_EVENT, payload);
      }
    }
  } catch {
  }
}

/** @param {string} apiBase @param {string} sourcePath @param {{ signal?: AbortSignal }} [options] */
async function uploadRetainPdf(apiBase, sourcePath, options = {}) {
  const fileName = path.basename(sourcePath);
  let blob;
  const fspAny = /** @type {any} */ (fsp);
  if (typeof fspAny.openAsBlob === 'function') {
    blob = await fspAny.openAsBlob(sourcePath, { type: 'application/pdf' });
  } else {
    blob = new Blob([await fsp.readFile(sourcePath)], { type: 'application/pdf' });
  }

  const form = new FormData();
  form.append('file', blob, fileName);
  form.append('developer_mode', 'false');
  return requestJson(`${apiBase}/api/v1/uploads`, {
    method: 'POST',
    body: form,
    ...(options?.signal ? { signal: options.signal } : {}),
  }, RETAINPDF_REQUEST_TIMEOUT_MS);
}

function stableIdempotencyKey(...parts) {
  return `paperquay-retainpdf-${crypto.createHash('sha256').update(parts.map((part) => String(part ?? '')).join('\n')).digest('hex').slice(0, 40)}`;
}

/** @param {{idempotencyKey?: string}} [options] */
async function createRetainPdfJob(apiBase, payload, options = {}) {
  const { idempotencyKey } = options;
  return requestJson(`${apiBase}/api/v1/jobs`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cleanString(idempotencyKey) ? { 'Idempotency-Key': cleanString(idempotencyKey) } : {}),
    },
    body: JSON.stringify(payload),
  }, RETAINPDF_REQUEST_TIMEOUT_MS);
}

/** @param {string} apiBase @param {string} jobId @param {{ signal?: AbortSignal }} [options] */
async function getRetainPdfJob(apiBase, jobId, options = {}) {
  const validJobId = assertValidRetainPdfJobId(jobId);
  return requestJson(`${apiBase}/api/v1/jobs/${encodeURIComponent(validJobId)}`, {
    ...(options?.signal ? { signal: options.signal } : {}),
  }, 60000);
}

async function cancelRetainPdfJob(apiBase, jobId) {
  const validJobId = assertValidRetainPdfJobId(jobId);
  return requestJson(`${apiBase}/api/v1/jobs/${encodeURIComponent(validJobId)}/cancel`, {
    method: 'POST',
  }, 60000);
}

async function getRetainPdfStageActions(apiBase, jobId) {
  const validJobId = assertValidRetainPdfJobId(jobId);
  return requestJson(`${apiBase}/api/v1/jobs/${encodeURIComponent(validJobId)}/stage-actions`, {}, 60000);
}

/** @param {any} error */
function isUnsupportedRetryModeError(error) {
  if (error?.status !== 400) return false;
  const haystack = [
    error?.errorCode,
    error?.message,
    error?.payload?.message,
    error?.payload?.error?.message,
    error?.payload?.error?.code,
  ].map(cleanString).join(' ').toLowerCase();
  return (
    haystack.includes('unsupported retry mode')
    || haystack.includes('unsupported_retry_mode')
    || haystack.includes('invalid_retry_mode')
    || haystack.includes('current_settings')
    || (haystack.includes('retry mode') && (haystack.includes('invalid') || haystack.includes('unsupported') || haystack.includes('unknown')))
    || (haystack.includes('mode') && haystack.includes('from_stage'))
  );
}

/**
 * @param {string} apiBase
 * @param {string} jobId
 * @param {{ stage?: string; mode?: string; create_new_job?: boolean; force_full_reprocess?: boolean; bypass_cache?: boolean; overrides?: Record<string, any> }} request
 * @param {{ idempotencyKey?: string }} [options]
 */
async function retryRetainPdfStage(apiBase, jobId, request, options = {}) {
  const validJobId = assertValidRetainPdfJobId(jobId);
  const { idempotencyKey } = options;
  const mode = request?.mode === 'current_settings' ? 'current_settings' : 'from_stage';
  return requestJson(`${apiBase}/api/v1/jobs/${encodeURIComponent(validJobId)}/retry-stage`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cleanString(idempotencyKey) ? { 'Idempotency-Key': cleanString(idempotencyKey) } : {}),
    },
    body: JSON.stringify({
      stage: request?.stage,
      mode,
      create_new_job: request?.create_new_job === true,
      force_full_reprocess: request?.force_full_reprocess === true,
      bypass_cache: Boolean(request?.bypass_cache),
      overrides: request?.overrides && typeof request.overrides === 'object' ? request.overrides : {},
    }),
  }, RETAINPDF_REQUEST_TIMEOUT_MS);
}

/** @param {string} apiBase @param {string} jobId @param {string} destinationPath @param {{ maxBytes?: number; timeoutMs?: number; signal?: AbortSignal }} [options] */
async function downloadRetainPdf(apiBase, jobId, destinationPath, options = {}) {
  return downloadRetainPdfEndpoint(apiBase, jobId, 'pdf', destinationPath, options);
}

/** @param {string} apiBase @param {string} jobId @param {string} destinationPath @param {{ maxBytes?: number; timeoutMs?: number; signal?: AbortSignal }} [options] */
async function downloadRetainPdfSideBySide(apiBase, jobId, destinationPath, options = {}) {
  return downloadRetainPdfEndpoint(apiBase, jobId, 'pdf/side-by-side', destinationPath, options);
}

/** @param {string} apiBase @param {string} jobId @param {string} suffix @param {string} destinationPath @param {{ maxBytes?: number; timeoutMs?: number; signal?: AbortSignal }} [options] */
async function downloadRetainPdfEndpoint(apiBase, jobId, suffix, destinationPath, options = {}) {
  const validJobId = assertValidRetainPdfJobId(jobId);
  const maxBytes = positiveInteger(options?.maxBytes, RETAINPDF_MAX_DOWNLOAD_BYTES);
  const timeoutMs = positiveInteger(options?.timeoutMs, RETAINPDF_REQUEST_TIMEOUT_MS);
  const signal = options?.signal;
  if (signal?.aborted) {
    throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
  }

  await fsp.mkdir(path.dirname(destinationPath), { recursive: true });
  const temporaryPath = `${destinationPath}.${process.pid}.${crypto.randomUUID()}.part`;
  const backupPath = `${destinationPath}.${process.pid}.${crypto.randomUUID()}.bak`;
  /** @type {import('node:fs/promises').FileHandle | undefined} */
  let handle;
  let movedExistingToBackup = false;
  try {
    await withFetchTimeout(
      `${apiBase}/api/v1/jobs/${encodeURIComponent(validJobId)}/${suffix}`,
      {
        headers: { 'X-API-Key': RETAINPDF_API_KEY },
        ...(signal ? { signal } : {}),
      },
      timeoutMs,
      async (response) => {
        if (!response.ok) {
          const text = await readTextLimited(response, 'RetainPDF download', RETAINPDF_ERROR_BODY_MAX_BYTES)
            .catch(async () => {
              await response.body?.cancel?.().catch(() => {});
              return '';
            });
          let message = text;
          try {
            message = cleanString(JSON.parse(text)?.message) || message;
          } catch {}
          throw new Error(`RetainPDF download HTTP ${response.status}: ${message.slice(0, 300)}`);
        }
        const declaredLength = Number(response.headers?.get?.('content-length'));
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
          await response.body?.cancel?.().catch(() => {});
          throw Object.assign(
            new Error(`RetainPDF download response exceeds the ${maxBytes} byte limit`),
            { code: 'HTTP_RESPONSE_TOO_LARGE' },
          );
        }
        if (!response.body) {
          throw new Error('RetainPDF 返回的译版 PDF 为空');
        }

        handle = await fsp.open(temporaryPath, 'wx', 0o600);
        const reader = response.body.getReader();
        let totalBytes = 0;
        const headerChunks = [];
        let headerCollected = 0;
        try {
          for (;;) {
            if (signal?.aborted) {
              await reader.cancel().catch(() => {});
              throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
            totalBytes += chunk.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw Object.assign(
                new Error(`RetainPDF download response exceeds the ${maxBytes} byte limit`),
                { code: 'HTTP_RESPONSE_TOO_LARGE' },
              );
            }
            if (headerCollected < 1024) {
              const slice = chunk.subarray(0, Math.min(chunk.byteLength, 1024 - headerCollected));
              headerChunks.push(Buffer.from(slice));
              headerCollected += slice.byteLength;
            }
            let offset = 0;
            while (offset < chunk.byteLength) {
              const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
              offset += bytesWritten;
            }
          }
        } finally {
          try { reader.releaseLock(); } catch {}
        }

        const headerPrefix = Buffer.concat(headerChunks).toString('latin1');
        if (totalBytes < 1024 || !headerPrefix.includes('%PDF-')) {
          throw new Error('RetainPDF 返回的译版 PDF 不完整或格式无效');
        }
        await handle.sync();
        await handle.close();
        handle = undefined;
      },
    );

    const hadExisting = await fsp.access(destinationPath).then(() => true, () => false);
    if (hadExisting) {
      await fsp.rename(destinationPath, backupPath);
      movedExistingToBackup = true;
    }
    await fsp.rename(temporaryPath, destinationPath);
    if (movedExistingToBackup) {
      await fsp.rm(backupPath, { force: true }).catch(() => {});
      movedExistingToBackup = false;
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => {});
      handle = undefined;
    }
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    if (movedExistingToBackup) {
      await fsp.rename(backupPath, destinationPath).catch(() => {});
    }
    throw error;
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
  }
  return destinationPath;
}

/** @param {{store: any; appPaths: any; appSettings?: any; polling?: {delay?: (ms: number) => Promise<void>; retryDelays?: number[]; attachRetryDelays?: number[]; intervalMs?: number}; detectFn?: Function; ensureFn?: Function; getActiveRetainPdfPaperIds?: () => string[]}} context */
function createRetainPdfIntegration(context) {
  const {
    store, appPaths, appSettings, polling = {},
    detectFn = detectRetainPdf, ensureFn = ensureRetainPdfRunning,
  } = context;
  async function normalizedConfig(raw, detected) {
    let secrets = {};
    try {
      secrets = appSettings?.getSecrets() ?? {};
    } catch {
      // Unavailable local decryption must still allow desktop references or environment credentials.
    }
    return normalizeRetainPdfDesktopConfig(raw, {
      secrets, capabilities: detected?.capabilities,
      pendingCredentialRefCheck: !detected?.running && Boolean(detected?.executablePath),
    });
  }
  const sleep = polling.delay ?? delay;
  const retryScale = Math.max(0, finiteNumber(process.env.PAPERQUAY_RETAINPDF_RETRY_SCALE) ?? 1);
  const retryDelays = (polling.retryDelays ?? [2500, 5000, 10000, 15000, 15000].map(
    (ms) => ms * retryScale,
  )).slice(0, 5);
  const attachRetryDelays = Array.isArray(polling.attachRetryDelays)
    ? polling.attachRetryDelays
    : RETAINPDF_ATTACH_RETRY_DELAYS_MS.map((ms) => ms * retryScale);
  const jobs = new Map();
  /** @type {WeakMap<object, AbortController>} */
  const runControllers = new WeakMap();
  const statePath = path.join(appPaths.dataDir, '.retainpdf-jobs.json');
  const downloadDir = path.join(appPaths.dataDir, '.retainpdf-downloads');
  let persistChain = Promise.resolve();

  function createRunToken() {
    return crypto.randomUUID();
  }

  function attachRunController(record) {
    const controller = new AbortController();
    runControllers.set(record, controller);
    return controller;
  }

  function getRunSignal(record) {
    return record ? runControllers.get(record)?.signal : undefined;
  }

  function abortRecord(record) {
    if (!record) return;
    try {
      runControllers.get(record)?.abort();
    } catch {}
  }

  function isCurrentRun(record, runToken = record?.runToken) {
    return Boolean(
      record
      && runToken
      && jobs.get(record.paperId) === record
      && record.runToken === runToken,
    );
  }

  async function sleepWithSignal(ms, signal) {
    if (signal?.aborted) return;
    let onAbort;
    const abortPromise = signal
      ? new Promise((resolve) => {
          onAbort = () => resolve(undefined);
          signal.addEventListener('abort', onAbort, { once: true });
        })
      : null;
    try {
      const waitPromise = sleep(ms);
      if (abortPromise) {
        await Promise.race([waitPromise, abortPromise]);
      } else {
        await waitPromise;
      }
    } finally {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  async function cleanupDownloadedFile(filePath) {
    if (!isStrictlyWithinDir(filePath, downloadDir)) return;
    await fsp.rm(filePath, { force: true }).catch(() => {});
  }

  function persistJobs() {
    const snapshot = {
      version: 1,
      jobs: [...jobs.values()],
    };
    const body = `${JSON.stringify(snapshot, null, 2)}\n`;
    persistChain = persistChain
      .then(async () => {
        await fsp.mkdir(appPaths.dataDir, { recursive: true });
        const temporaryPath = `${statePath}.${process.pid}.tmp`;
        await fsp.writeFile(temporaryPath, body, 'utf8');
        await fsp.rename(temporaryPath, statePath);
      })
      .catch(() => {});
    return persistChain;
  }

  function publish(record, phase = 'progress', runToken = record?.runToken) {
    if (!isCurrentRun(record, runToken)) return false;
    broadcastRetainPdfEvent({
      phase,
      job: publicJobRecord(record),
    });
    return true;
  }

  function touch(record, options = {}) {
    const runToken = options.runToken ?? record?.runToken;
    if (!isCurrentRun(record, runToken)) return false;
    record.updatedAt = Date.now();
    publish(record, 'progress', runToken);
    if (options.persist !== false) {
      void persistJobs();
    }
    return true;
  }

  function failJob(record, error, runToken = record?.runToken) {
    if (!isCurrentRun(record, runToken)) return false;
    record.status = 'failed';
    if (error?.errorCode && !record.failureCode) record.failureCode = String(error.errorCode);
    record.error = error instanceof Error ? error.message : String(error);
    record.stageDetail = record.error;
    record.updatedAt = Date.now();
    publish(record, 'failed', runToken);
    void persistJobs();
    return true;
  }

  function cancelRecord(record, runToken = record?.runToken) {
    if (!isCurrentRun(record, runToken)) return false;
    const alreadyCanceled = record.status === 'canceled';
    record.status = 'canceled';
    record.stageDetail = '已取消';
    record.cancelRequested = true;
    record.updatedAt = Date.now();
    abortRecord(record);
    if (!alreadyCanceled) {
      publish(record, 'canceled', runToken);
    }
    void persistJobs();
    return true;
  }

  async function resolvePaperPdf(paperId) {
    const paper = store.getPaper(paperId);
    if (!paper) {
      throw new Error('文献不存在或已被删除');
    }
    const sourceState = resolvePrimaryPdfState(paper);
    if (sourceState.sourceStatus === 'ambiguous') {
      throw ambiguousOriginalsError(paper.id, sourceState.candidateAttachmentIds);
    }
    const sourcePath = findPaperPdfPath(paper);
    if (!sourcePath) {
      throw new Error('这篇文献没有可翻译的原始 PDF');
    }
    const stat = await fsp.stat(sourcePath).catch(() => null);
    if (!stat?.isFile()) {
      throw new Error('原始 PDF 文件不存在，请先重新定位附件');
    }
    return { paper, sourcePath };
  }

  function assertTranslationSource(record, paperOverride = null) {
    const current = paperOverride ?? store.getPaper(record.paperId);
    if (!current) {
      /** @type {Error & { code?: string; sourceChanged?: boolean }} */
      const error = new Error('PDF_SOURCE_CHANGED: 原文已更换或文献已删除，已保留既有译版附件，请重新发起翻译');
      error.code = 'PDF_SOURCE_CHANGED';
      error.sourceChanged = true;
      throw error;
    }
    const sourceState = resolvePrimaryPdfState(current);
    if (sourceState.sourceStatus === 'ambiguous') {
      throw ambiguousOriginalsError(current.id, sourceState.candidateAttachmentIds);
    }
    if (
      sourceState.sourceStatus !== 'single'
      || (current.sourceRevision ?? 0) !== (record.sourceRevision ?? 0)
      || (record.sourceAttachmentId && record.sourceAttachmentId !== sourceState.primaryAttachmentId)
    ) {
      /** @type {Error & { code?: string; sourceChanged?: boolean }} */
      const error = new Error('PDF_SOURCE_CHANGED: 原文已更换，已保留既有译版附件，请重新发起翻译');
      error.code = 'PDF_SOURCE_CHANGED';
      error.sourceChanged = true;
      throw error;
    }
  }

  async function persistTranslationWithFence(record, mutatedPaper, expectedUpdatedAt, runToken = record?.runToken) {
    if (!isCurrentRun(record, runToken) || record.cancelRequested) {
      throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
    }
    if (typeof store.applyPaperChange === 'function') {
      store.applyPaperChange({
        paperId: record.paperId,
        expectedUpdatedAt,
        change(current) {
          if (!isCurrentRun(record, runToken) || record.cancelRequested) {
            throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
          }
          assertTranslationSource(record, current);
          current.attachments = mutatedPaper.attachments;
        },
      });
      invalidateAttachmentAvailability();
      return;
    }
    if (!isCurrentRun(record, runToken) || record.cancelRequested) {
      throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
    }
    assertTranslationSource(record);
    store.savePaper(mutatedPaper);
    invalidateAttachmentAvailability();
  }

  async function attachDownloadedPdf(record, runToken = record?.runToken) {
    const downloadedPath = cleanString(record?.downloadedPath);
    if (!isCurrentRun(record, runToken)) {
      await cleanupDownloadedFile(downloadedPath);
      return;
    }
    if (record.cancelRequested) {
      await cleanupDownloadedFile(downloadedPath);
      record.downloadedPath = '';
      cancelRecord(record, runToken);
      return;
    }
    if (!isStrictlyWithinDir(downloadedPath, downloadDir)) {
      throw new Error('RetainPDF 下载路径越界，已拒绝附加');
    }

    if (positiveInteger(record.attachAttempts, 0) >= RETAINPDF_MAX_ATTACH_ATTEMPTS) {
      await cleanupDownloadedFile(downloadedPath);
      record.downloadedPath = '';
      throw new Error('译版 PDF 自动附加多次失败，请重新发起任务或手动附加');
    }

    const signal = getRunSignal(record);
    while (positiveInteger(record.attachAttempts, 0) < RETAINPDF_MAX_ATTACH_ATTEMPTS) {
      if (!isCurrentRun(record, runToken)) {
        await cleanupDownloadedFile(downloadedPath);
        return;
      }
      if (record.cancelRequested) {
        await cleanupDownloadedFile(downloadedPath);
        record.downloadedPath = '';
        cancelRecord(record, runToken);
        return;
      }

      const paper = store.getPaper(record.paperId);
      if (!paper) {
        await cleanupDownloadedFile(downloadedPath);
        record.downloadedPath = '';
        throw new Error('文献不存在或已被删除，无法附加译版 PDF');
      }
      try {
        assertTranslationSource(record, paper);
      } catch (sourceError) {
        await cleanupDownloadedFile(downloadedPath);
        record.downloadedPath = '';
        throw sourceError;
      }

      const attempt = positiveInteger(record.attachAttempts, 0) + 1;
      record.status = 'attaching';
      record.stageDetail = '正在附加译版 PDF';
      record.attachAttempts = attempt;
      touch(record, { runToken });

      const settings = store.loadSettings();
      const expectedUpdatedAt = paper.updatedAt;
      const existingPrimary = (cleanString(record.attachmentId)
        ? (paper.attachments || []).find((item) => (
          item.id === record.attachmentId
          && item.kind === 'translated-pdf'
          && inferTranslatedPdfVariant(item) !== 'sbs'
        ))
        : null)
        ?? (paper.attachments || []).find((item) => (
          item.kind === 'translated-pdf'
          && inferTranslatedPdfVariant(item) !== 'sbs'
          && cleanString(item.language).toLowerCase() === 'zh-cn'
        ))
        ?? null;

      try {
        const result = await addTranslatedPdfAttachment({
          paper,
          sourcePath: downloadedPath,
          kind: 'translated-pdf',
          language: 'zh-CN',
          variant: 'standard',
          ...(existingPrimary ? { replaceAttachmentId: existingPrimary.id } : {}),
          settings,
          appPaths,
          persist: async () => {
            await persistTranslationWithFence(record, paper, expectedUpdatedAt, runToken);
          },
          listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
        });

        await cleanupDownloadedFile(downloadedPath);
        if (!isCurrentRun(record, runToken)) {
          return;
        }
        record.status = 'attached';
        record.stage = 'finished';
        record.stageDetail = '译版 PDF 已附加';
        record.attachmentId = result.attachment?.id ?? '';
        record.attachAttempts = 0;
        record.downloadedPath = '';
        record.pageCountMismatch = result.pageCountMismatch ?? null;
        record.updatedAt = Date.now();
        const updatedPaper = store.getPaper(record.paperId) ?? paper;
        broadcastRetainPdfEvent({
          phase: 'attached',
          variant: 'standard',
          job: publicJobRecord(record),
          paper: updatedPaper,
          pageCountMismatch: record.pageCountMismatch,
        });
        void persistJobs();

        const records = [...jobs.values()].sort((left, right) => right.updatedAt - left.updatedAt);
        for (const stale of records.slice(30)) {
          if (!isActiveStatus(stale.status)) {
            jobs.delete(stale.paperId);
          }
        }
        void persistJobs();
        return;
      } catch (error) {
        if (!isCurrentRun(record, runToken) || record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
          await cleanupDownloadedFile(downloadedPath);
          if (isCurrentRun(record, runToken)) {
            record.downloadedPath = '';
            cancelRecord(record, runToken);
          }
          return;
        }
        if (isPaperConflictError(error) && attempt < RETAINPDF_MAX_ATTACH_ATTEMPTS) {
          const backoffMs = attachRetryDelays[attempt - 1] ?? (100 * attempt);
          await sleepWithSignal(backoffMs, signal);
          continue;
        }
        await cleanupDownloadedFile(downloadedPath);
        record.downloadedPath = '';
        throw error;
      }
    }

    await cleanupDownloadedFile(downloadedPath);
    record.downloadedPath = '';
    throw new Error('译版 PDF 自动附加多次失败，请重新发起任务或手动附加');
  }

  async function downloadAndAttach(record, apiBase, runToken = record?.runToken) {
    if (!isCurrentRun(record, runToken)) {
      return;
    }
    if (record.cancelRequested) {
      cancelRecord(record, runToken);
      return;
    }
    const validJobId = assertValidRetainPdfJobId(record?.jobId);
    record.status = 'downloading';
    record.stageDetail = '正在下载译版 PDF';
    touch(record, { runToken });
    const destinationPath = resolveRetainPdfDownloadPath(downloadDir, validJobId, '', runToken);
    try {
      await downloadRetainPdf(apiBase, validJobId, destinationPath, { signal: getRunSignal(record) });
    } catch (error) {
      await cleanupDownloadedFile(destinationPath);
      throw error;
    }
    if (!isCurrentRun(record, runToken) || record.cancelRequested) {
      await cleanupDownloadedFile(destinationPath);
      if (isCurrentRun(record, runToken)) {
        cancelRecord(record, runToken);
      }
      return;
    }
    record.downloadedPath = destinationPath;
    record.updatedAt = Date.now();
    void persistJobs();
    await attachDownloadedPdf(record, runToken);
  }

  async function downloadSideBySideForRecord(record, apiBase) {
    const runToken = record?.runToken;
    const validJobId = assertValidRetainPdfJobId(record?.jobId);
    const destinationPath = resolveRetainPdfDownloadPath(
      downloadDir,
      validJobId,
      'side-by-side',
      createRunToken(),
    );
    await downloadRetainPdfSideBySide(apiBase, validJobId, destinationPath);
    try {
      for (let attempt = 1; attempt <= RETAINPDF_MAX_ATTACH_ATTEMPTS; attempt += 1) {
        if (!isCurrentRun(record, runToken) || record.cancelRequested) {
          throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
        }
        const paper = store.getPaper(record.paperId);
        if (!paper) throw new Error('文献不存在或已被删除，无法附加双栏对照 PDF');
        assertTranslationSource(record, paper);
        const expectedUpdatedAt = paper.updatedAt;
        const existingSbs = (cleanString(record.sideBySideAttachmentId)
          ? (paper.attachments || []).find((item) => (
            item.id === record.sideBySideAttachmentId
            && item.kind === 'translated-pdf'
            && inferTranslatedPdfVariant(item) === 'sbs'
          ))
          : null)
          ?? (paper.attachments || []).find((item) => (
            item.kind === 'translated-pdf'
            && inferTranslatedPdfVariant(item) === 'sbs'
            && cleanString(item.language).toLowerCase() === 'zh-cn'
          ))
          ?? null;
        try {
          const result = await addTranslatedPdfAttachment({
            paper,
            sourcePath: destinationPath,
            kind: 'translated-pdf',
            language: 'zh-CN',
            variant: 'sbs',
            ...(existingSbs ? { replaceAttachmentId: existingSbs.id } : {}),
            settings: store.loadSettings(),
            appPaths,
            persist: async () => {
              await persistTranslationWithFence(record, paper, expectedUpdatedAt, runToken);
            },
            listAttachmentsByStoredPath: (storedPath) => store.findAttachmentsByStoredPath(storedPath),
          });
          if (!isCurrentRun(record, runToken)) {
            throw Object.assign(new Error('RetainPDF 翻译任务已取消'), { code: 'RETAINPDF_CANCELED' });
          }
          // 保留主译版 attachmentId 与任务状态（ready/attached），仅独立记录双栏对照附件 ID 并广播文献刷新。
          record.sideBySideAttachmentId = result.attachment?.id ?? '';
          record.updatedAt = Date.now();
          await persistJobs();
          const updatedPaper = store.getPaper(record.paperId) ?? paper;
          broadcastRetainPdfEvent({
            phase: 'attached',
            variant: 'sbs',
            job: publicJobRecord(record),
            paper: updatedPaper,
            sideBySideAttachmentId: record.sideBySideAttachmentId,
          });
          return publicJobRecord(record);
        } catch (error) {
          if (isPaperConflictError(error) && attempt < RETAINPDF_MAX_ATTACH_ATTEMPTS) {
            const backoffMs = attachRetryDelays[attempt - 1] ?? (100 * attempt);
            await sleepWithSignal(backoffMs, getRunSignal(record));
            continue;
          }
          throw error;
        }
      }
      throw new Error('双栏对照 PDF 自动附加多次失败，请稍后重试');
    } finally {
      await cleanupDownloadedFile(destinationPath);
    }
  }

  async function pollJob(record, apiBase, runToken = record?.runToken) {
    const deadline = Date.now() + RETAINPDF_JOB_TIMEOUT_MS;
    const signal = getRunSignal(record);
    let lastSignature = '';
    let consecutiveFailures = 0;

    while (!record.cancelRequested && isCurrentRun(record, runToken) && Date.now() < deadline) {
      let detail;
      try {
        detail = await getRetainPdfJob(apiBase, record.jobId, { signal });
        consecutiveFailures = 0;
      } catch (error) {
        if (!isCurrentRun(record, runToken) || record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
          return;
        }
        const transient = !error?.status || error.status === 429 || error.status >= 500;
        if (!transient || consecutiveFailures >= retryDelays.length) throw error;
        await sleepWithSignal(retryDelays[consecutiveFailures++], signal);
        continue;
      }
      if (!isCurrentRun(record, runToken) || record.cancelRequested) return;
      const snapshot = extractRetainPdfProgress(detail);
      const signature = JSON.stringify([
        snapshot.status,
        snapshot.stage,
        snapshot.stageDetail,
        snapshot.progress,
      ]);

      record.status = snapshot.status === 'queued' ? 'queued' : 'running';
      record.stage = snapshot.stage;
      record.stageDetail = snapshot.stageDetail;
      record.progress = snapshot.progress;
      record.error = snapshot.error;
      Object.assign(record, failureDiagnostics(snapshot));
      record.updatedAt = Date.now();

      if (signature !== lastSignature) {
        lastSignature = signature;
        publish(record, 'progress', runToken);
        void persistJobs();
      }

      if (isTerminalSuccess(snapshot.status)) {
        await downloadAndAttach(record, apiBase, runToken);
        return;
      }
      if (isTerminalFailure(snapshot.status)) {
        throw new Error(snapshot.error || 'RetainPDF 翻译任务失败');
      }
      if (isTerminalCanceled(snapshot.status)) {
        cancelRecord(record, runToken);
        return;
      }

      await sleepWithSignal(polling.intervalMs ?? RETAINPDF_POLL_INTERVAL_MS, signal);
    }

    if (!isCurrentRun(record, runToken) || record.cancelRequested) {
      return;
    }
    throw new Error('RetainPDF 翻译任务等待超时');
  }

  function pollJobInBackground(record, apiBase, runToken = record?.runToken) {
    void (async () => {
      try {
        await pollJob(record, apiBase, runToken);
      } catch (error) {
        if (!isCurrentRun(record, runToken)) {
          return;
        }
        if (record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
          cancelRecord(record, runToken);
          return;
        }
        failJob(record, error, runToken);
      }
    })();
  }

  async function executeJob(record, apiBase, running, runToken = record?.runToken) {
    const signal = getRunSignal(record);
    try {
      if (!isCurrentRun(record, runToken)) {
        return;
      }
      if (record.cancelRequested) {
        cancelRecord(record, runToken);
        return;
      }

      const { configPath, raw } = await loadRetainPdfDesktopConfig(running);
      const config = await normalizedConfig(raw, running);
      if (!config.ready) {
        throw new Error(`RetainPDF 配置不完整：${config.missing.join('、')}`);
      }

      const { sourcePath } = await resolvePaperPdf(record.paperId);
      if (!isCurrentRun(record, runToken)) return;
      if (record.cancelRequested) { cancelRecord(record, runToken); return; }
      record.status = 'uploading';
      record.stageDetail = '正在上传 PDF 到 RetainPDF';
      record.configPath = configPath;
      touch(record, { runToken });

      assertTranslationSource(record);
      const upload = await uploadRetainPdf(apiBase, sourcePath, { signal });
      const uploadId = cleanString(upload?.upload_id);
      if (!uploadId) {
        throw new Error('RetainPDF 上传响应缺少 upload_id');
      }
      if (!isCurrentRun(record, runToken)) return;
      if (record.cancelRequested) {
        cancelRecord(record, runToken);
        return;
      }

      record.status = 'submitting';
      record.stageDetail = '正在创建 RetainPDF 翻译任务';
      record.submissionOutcomeUnknown = false;
      touch(record, { runToken });
      let job;
      try {
        // 不向创建请求透传 abort signal，确保若远端已建任务，返回 job_id 后可执行远端取消补偿。
        job = await createRetainPdfJob(
          apiBase,
          buildRetainPdfJobPayload(config, uploadId),
          { idempotencyKey: stableIdempotencyKey(record.paperId, record.submissionAttemptKey) },
        );
      } catch (submitError) {
        if (isCurrentRun(record, runToken) && (!Number(submitError?.status) || submitError?.code === 'RETAINPDF_TIMEOUT')) {
          record.submissionOutcomeUnknown = true;
          record.updatedAt = Date.now();
          void persistJobs();
        }
        throw submitError;
      }
      const rawJobId = cleanString(job?.job_id);
      if (!rawJobId) {
        throw new Error('RetainPDF 创建任务响应缺少 job_id');
      }
      const jobId = assertValidRetainPdfJobId(rawJobId);

      if (!isCurrentRun(record, runToken) || record.cancelRequested) {
        await cancelRetainPdfJob(apiBase, jobId).catch(() => {});
        if (isCurrentRun(record, runToken)) {
          record.jobId = jobId;
          record.submissionOutcomeUnknown = false;
          cancelRecord(record, runToken);
        }
        return;
      }
      record.jobId = jobId;
      record.submissionOutcomeUnknown = false;
      record.status = 'running';
      record.stage = cleanString(job?.stage ?? 'queued');
      record.stageDetail = 'RetainPDF 已接收任务';
      touch(record, { runToken });

      await pollJob(record, apiBase, runToken);
    } catch (error) {
      if (!isCurrentRun(record, runToken)) {
        return;
      }
      if (record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
        cancelRecord(record, runToken);
        return;
      }
      failJob(record, error, runToken);
    }
  }

  async function resumeRecord(record, runToken = record?.runToken) {
    try {
      if (!isCurrentRun(record, runToken)) {
        return;
      }
      if (record.cancelRequested) {
        cancelRecord(record, runToken);
        return;
      }
      const detected = await ensureFn();
      if (!isCurrentRun(record, runToken)) {
        return;
      }
      if (record.cancelRequested) {
        cancelRecord(record, runToken);
        return;
      }
      if (record.status === 'downloading' || record.status === 'attaching') {
        if (
          isStrictlyWithinDir(record.downloadedPath, downloadDir)
          && await fsp.stat(record.downloadedPath).then((stat) => stat.isFile()).catch(() => false)
        ) {
          await attachDownloadedPdf(record, runToken);
          return;
        }
        if (record.jobId) {
          await downloadAndAttach(record, detected.apiBase, runToken);
          return;
        }
      }
      if (record.jobId) {
        await pollJob(record, detected.apiBase, runToken);
        return;
      }
      failJob(record, new Error('上次 RetainPDF 任务未完成提交，请重新发起'), runToken);
    } catch (error) {
      if (!isCurrentRun(record, runToken)) {
        return;
      }
      if (record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
        cancelRecord(record, runToken);
        return;
      }
      failJob(record, error, runToken);
    }
  }

  const ready = readJsonFile(statePath)
    .then((snapshot) => {
      const storedJobs = Array.isArray(snapshot?.jobs) ? snapshot.jobs : [];
      for (const job of storedJobs) {
        if (!job?.paperId) {
          continue;
        }
        const record = {
          ...job,
          runToken: cleanString(job.runToken) || createRunToken(),
          stage: cleanString(job.stage),
          stageDetail: cleanString(job.stageDetail),
          error: cleanString(job.error),
          sideBySideAttachmentId: cleanString(job.sideBySideAttachmentId),
        };
        jobs.set(job.paperId, record);
      }
      for (const record of jobs.values()) {
        // 新进程启动后，starting/uploading/submitting 的发起者已经不存在，
        // 也没有可恢复的远端 job；直接标记为可重试失败，而不是永久占位。
        if (['starting', 'uploading', 'submitting'].includes(record.status)) {
          failJob(
            record,
            new Error('上次 RetainPDF 任务在启动/上传阶段中断，请重新发起翻译'),
            record.runToken,
          );
          continue;
        }

        if (isStaleActiveRecord(record)) {
          failJob(record, new Error('RetainPDF 任务已超时中断，请重新发起翻译'), record.runToken);
          continue;
        }

        if (RESUME_STATUSES.has(record.status)) {
          record.runToken = createRunToken();
          attachRunController(record);
          void resumeRecord(record, record.runToken);
        }
      }
    })
    .catch(() => {});

  const startingInFlight = new Set();

  async function startTranslation({ paperId }) {
    const targetPaperId = cleanString(paperId);
    if (!targetPaperId) {
      throw new Error('paperId is required');
    }
    if (startingInFlight.has(targetPaperId)) {
      throw new Error('该文献已有 RetainPDF 翻译任务在进行');
    }
    // 同步占位，消除检查 jobs 与 jobs.set 之间跨 await 的双击 TOCTOU 竞态。
    startingInFlight.add(targetPaperId);

    try {
      await ready;

      const existing = jobs.get(targetPaperId);
      if (existing && isActiveStatus(existing.status)) {
        if (!isStaleActiveRecord(existing)) {
          throw new Error('该文献已有 RetainPDF 翻译任务在进行');
        }
        // 僵死的 active 记录不应永久阻塞重译：先中止旧运行并标记失败，再按新任务重新开始。
        existing.cancelRequested = true;
        abortRecord(existing);
        failJob(existing, new Error('上一次 RetainPDF 任务已中断，已重新发起翻译'), existing.runToken);
      }

      const { paper } = await resolvePaperPdf(targetPaperId);
      const detected = await detectFn();
      if (!detected.running && !detected.executablePath) {
        throw new Error('未找到本机安装的 RetainPDF，请先安装或设置 RETAINPDF_EXE');
      }
      const { configPath, raw } = await loadRetainPdfDesktopConfig(detected);
      const config = await normalizedConfig(raw, detected);
      if (!config.ready && !config.pendingCredentialRefCheck) {
        throw new Error(`RetainPDF 配置不完整：${config.missing.join('、')}。请先在 RetainPDF 设置中完成配置`);
      }

      const sourceState = resolvePrimaryPdfState(paper);
      const now = Date.now();
      const runToken = createRunToken();
      const record = {
        paperId: targetPaperId,
        sourceRevision: paper.sourceRevision ?? 0,
        sourceAttachmentId: sourceState.primaryAttachmentId ?? null,
        paperTitle: cleanString(paper.title) || path.basename(findPaperPdfPath(paper) || ''),
        jobId: '',
        runToken,
        status: 'starting',
        stage: '',
        stageDetail: '正在启动 RetainPDF',
        progress: null,
        error: '',
        createdAt: now,
        updatedAt: now,
        attachmentId: '',
        sideBySideAttachmentId: '',
        pageCountMismatch: null,
        configPath,
        downloadedPath: '',
        cancelRequested: false,
        attachAttempts: 0,
        submissionAttemptKey: crypto.randomUUID(),
      };
      attachRunController(record);
      if (existing) {
        existing.cancelRequested = true;
        abortRecord(existing);
      }
      jobs.set(targetPaperId, record);
      publish(record, 'progress', runToken);
      await persistJobs();

      void (async () => {
        try {
          const running = await ensureFn();
          if (!isCurrentRun(record, runToken)) return;
          if (record.cancelRequested) { cancelRecord(record, runToken); return; }
          await executeJob(record, running.apiBase, running, runToken);
        } catch (error) {
          if (!isCurrentRun(record, runToken)) return;
          if (record.cancelRequested || error?.code === 'RETAINPDF_CANCELED') {
            cancelRecord(record, runToken);
            return;
          }
          failJob(record, error, runToken);
        }
      })();

      return publicJobRecord(record);
    } finally {
      startingInFlight.delete(targetPaperId);
    }
  }

  async function cancelTranslation({ paperId }) {
    await ready;
    const record = jobs.get(cleanString(paperId));
    if (!record) {
      throw new Error('未找到该文献的 RetainPDF 翻译任务');
    }
    if (!isActiveStatus(record.status)) {
      throw new Error('该 RetainPDF 任务已经结束');
    }

    const runToken = record.runToken;
    record.cancelRequested = true;
    abortRecord(record);
    if (record.jobId && isValidRetainPdfJobId(record.jobId)) {
      const detected = await detectFn();
      if (detected.running) {
        await cancelRetainPdfJob(detected.apiBase, record.jobId).catch(() => {});
      }
    }
    cancelRecord(record, runToken);
    return publicJobRecord(record);
  }

  async function getStatus() {
    await ready;
    const detected = await detectFn();
    let config = null;
    let configPath = '';
    try {
      const loaded = await loadRetainPdfDesktopConfig(detected);
      configPath = loaded.configPath;
      config = await normalizedConfig(loaded.raw, detected);
    } catch {
      config = null;
    }

    return {
      degraded: detected.degraded === true,
      healthStatus: detected.status || '',
      supportsDesktopCredentialRef: detected.capabilities?.supports_desktop_credential_ref === true,
      appVersion: cleanString(detected.appVersion || detected.capabilities?.app_version || detected.capabilities?.version),
      mcpCompatible: detected.mcpCompatible === true,
      rprFitAvailable: detected.capabilities?.render_engines?.rpr_fit?.available === true,
      installed: Boolean(detected.executablePath),
      running: detected.running,
      apiBase: detected.apiBase,
      executablePath: detected.executablePath,
      config: publicRetainPdfConfig(config, configPath),
      jobs: [...jobs.values()]
        .sort((left, right) => right.updatedAt - left.updatedAt)
        .map(publicJobRecord),
    };
  }

  async function getTranslation({ paperId }) {
    await ready;
    const record = jobs.get(cleanString(paperId));
    return record ? publicJobRecord(record) : null;
  }

  async function getStageActions({ paperId }) {
    await ready;
    const record = jobs.get(cleanString(paperId));
    const fallback = { available: false, jobId: record?.jobId ?? '', stages: [] };
    if (!record?.jobId || !isValidRetainPdfJobId(record.jobId)) return fallback;
    const detected = await detectFn();
    if (!detected.running || !detected.apiBase) return fallback;
    try {
      const data = await getRetainPdfStageActions(detected.apiBase, record.jobId);
      const stages = Array.isArray(data?.stages)
        ? data.stages
        : Array.isArray(data?.actions)
          ? data.actions
          : Array.isArray(data) ? data : [];
      return { available: true, jobId: record.jobId, stages, ...(data && typeof data === 'object' ? data : {}) };
    } catch {
      return fallback;
    }
  }

  /**
   * @param {{
   *   paperId: string;
   *   stage: 'ocr' | 'translation' | 'render';
   *   createNewJob?: boolean;
   *   forceFullReprocess?: boolean;
   *   allowPartialExport?: boolean;
   *   bypassCache?: boolean;
   *   useCurrentSettings?: boolean;
   * }} params
   * @returns {Promise<ReturnType<typeof publicJobRecord> & {attachedToActiveDerivedJob?: boolean}>}
   */
  async function retryStage({
    paperId,
    stage,
    createNewJob = true,
    forceFullReprocess = false,
    allowPartialExport = false,
    bypassCache,
    useCurrentSettings = false,
  }) {
    await ready;
    const targetPaperId = cleanString(paperId);
    if (!['ocr', 'translation', 'render'].includes(stage)) throw new Error('无效的 RetainPDF 重试阶段');
    if (startingInFlight.has(targetPaperId)) {
      throw new Error('该文献已有 RetainPDF 翻译任务在进行');
    }
    startingInFlight.add(targetPaperId);
    try {
      const existing = jobs.get(targetPaperId);
      if (!existing?.jobId) {
        throw new Error('RetainPDF 任务缺少 job_id，无法重试阶段');
      }
      const sourceJobId = assertValidRetainPdfJobId(existing.jobId);
      if (isActiveStatus(existing.status)) {
        if (!isStaleActiveRecord(existing)) {
          throw new Error('该文献已有 RetainPDF 翻译任务在进行');
        }
        existing.cancelRequested = true;
        abortRecord(existing);
        failJob(existing, new Error('上一次 RetainPDF 任务已中断，已重新发起阶段重试'), existing.runToken);
      }
      const detected = await ensureFn();
      if (!detected.running || !detected.apiBase) throw new Error('RetainPDF 服务未运行');

      const shouldUseCurrentSettings = stage === 'ocr'
        && forceFullReprocess === true
        && useCurrentSettings === true;
      const resolvedBypassCache = typeof bypassCache === 'boolean'
        ? bypassCache
        : stage === 'translation';
      const fallbackOverrides = allowPartialExport === true
        ? { translation: { options: { allow_partial_export: true } } }
        : {};
      /** @type {Record<string, any>} */
      let overrides = fallbackOverrides;
      let mode = 'from_stage';
      if (shouldUseCurrentSettings) {
        const { raw } = await loadRetainPdfDesktopConfig(detected);
        const config = await normalizedConfig(raw, detected);
        if (containsEncryptedCredential([config.ocr, config.translation, config.render])) {
          throw Object.assign(new Error('RetainPDF encrypted_credential_rejected：凭证已加密，请升级 RetainPDF 或在 PaperQuay 设置填写覆盖凭证'), {
            errorCode: 'encrypted_credential_rejected',
          });
        }
        if (!config.ready) {
          throw new Error(`RetainPDF 配置不完整：${config.missing.join('、')}`);
        }
        mode = 'current_settings';
        overrides = {
          ocr: { ...config.ocr },
          translation: allowPartialExport === true
            ? {
                ...config.translation,
                options: { ...(config.translation.options ?? {}), allow_partial_export: true },
              }
            : { ...config.translation },
          render: { ...config.render },
        };
      }

      // 每次阶段重试均分配全新 record、runToken 与独立 AbortController，避免与旧轮询/旧下载共享引用。
      const now = Date.now();
      const runToken = createRunToken();
      const record = {
        paperId: targetPaperId,
        sourceRevision: existing.sourceRevision ?? 0,
        sourceAttachmentId: existing.sourceAttachmentId ?? null,
        paperTitle: existing.paperTitle,
        jobId: sourceJobId,
        runToken,
        status: 'submitting',
        stage,
        stageDetail: '正在提交阶段重试',
        progress: null,
        error: '',
        createdAt: now,
        updatedAt: now,
        attachmentId: existing.attachmentId ?? '',
        sideBySideAttachmentId: cleanString(existing.sideBySideAttachmentId),
        pageCountMismatch: null,
        configPath: existing.configPath ?? '',
        downloadedPath: '',
        cancelRequested: false,
        attachAttempts: 0,
        submissionAttemptKey: crypto.randomUUID(),
        failureCode: undefined,
        failedStage: undefined,
        failureCategory: undefined,
        retryable: undefined,
        suggestion: undefined,
      };
      attachRunController(record);
      existing.cancelRequested = true;
      abortRecord(existing);
      jobs.set(targetPaperId, record);
      touch(record, { runToken });
      const request = {
        stage,
        mode,
        create_new_job: createNewJob === true,
        force_full_reprocess: forceFullReprocess === true,
        bypass_cache: resolvedBypassCache,
        overrides,
      };
      try {
        let response;
        try {
          response = await retryRetainPdfStage(
            detected.apiBase,
            sourceJobId,
            request,
            { idempotencyKey: stableIdempotencyKey(targetPaperId, record.submissionAttemptKey) },
          );
        } catch (retryError) {
          if (request.mode === 'current_settings' && isUnsupportedRetryModeError(retryError)) {
            response = await retryRetainPdfStage(
              detected.apiBase,
              sourceJobId,
              {
                ...request,
                mode: 'from_stage',
                force_full_reprocess: true,
                overrides: fallbackOverrides,
              },
              { idempotencyKey: stableIdempotencyKey(targetPaperId, record.submissionAttemptKey, 'fallback-from-stage') },
            );
          } else {
            throw retryError;
          }
        }
        const nextJobId = cleanString(response?.job_id ?? response?.jobId);
        const resolvedJobId = nextJobId ? assertValidRetainPdfJobId(nextJobId) : sourceJobId;
        if (!isCurrentRun(record, runToken) || record.cancelRequested) {
          // 即使任务已取消或被新任务取代，也必须对新返回的远端 job 执行取消补偿，但不广播过期事件。
          if (resolvedJobId && isValidRetainPdfJobId(resolvedJobId)) {
            await cancelRetainPdfJob(detected.apiBase, resolvedJobId).catch(() => {});
          }
          if (isCurrentRun(record, runToken)) {
            record.jobId = resolvedJobId;
            cancelRecord(record, runToken);
            return publicJobRecord(record);
          }
          return publicJobRecord({ ...record, jobId: resolvedJobId, status: 'canceled' });
        }
        record.jobId = resolvedJobId;
        record.status = 'running';
        touch(record, { runToken });
        pollJobInBackground(record, detected.apiBase, runToken);
        return publicJobRecord(record);
      } catch (error) {
        const activeJobId = error?.status === 409 && error?.errorCode === 'derived_job_active'
          ? cleanString(
            error.payload?.error?.details?.active_job_id
            ?? error.payload?.error?.details?.derived_job_id
            ?? error.payload?.error?.details?.job_id
            ?? error.payload?.data?.job_id,
          )
          : '';
        if (activeJobId) {
          let validatedActiveJobId;
          try {
            validatedActiveJobId = assertValidRetainPdfJobId(activeJobId);
          } catch (validationError) {
            failJob(record, validationError, runToken);
            throw validationError;
          }
          if (!isCurrentRun(record, runToken) || record.cancelRequested) {
            await cancelRetainPdfJob(detected.apiBase, validatedActiveJobId).catch(() => {});
            if (isCurrentRun(record, runToken)) {
              record.jobId = validatedActiveJobId;
              record.stageDetail = '已接管活跃派生任务';
              cancelRecord(record, runToken);
              return { ...publicJobRecord(record), attachedToActiveDerivedJob: true };
            }
            return {
              ...publicJobRecord({ ...record, jobId: validatedActiveJobId, status: 'canceled' }),
              attachedToActiveDerivedJob: true,
            };
          }
          record.jobId = validatedActiveJobId;
          record.stageDetail = '已接管活跃派生任务';
          record.status = 'running';
          touch(record, { runToken });
          pollJobInBackground(record, detected.apiBase, runToken);
          return { ...publicJobRecord(record), attachedToActiveDerivedJob: true };
        }
        if (error?.status === 409 && error?.errorCode === 'derived_job_active') {
          const conflict = Object.assign(new Error('derived_job_active：远端已有活跃派生任务，但响应未提供 job_id'), {
            errorCode: 'derived_job_active',
            status: 409,
          });
          failJob(record, conflict, runToken);
          throw conflict;
        }
        if (!isCurrentRun(record, runToken)) {
          return publicJobRecord({ ...record, status: 'canceled' });
        }
        if (record.cancelRequested) {
          cancelRecord(record, runToken);
          return publicJobRecord(record);
        }
        failJob(record, error, runToken);
        throw error;
      }
    } finally {
      startingInFlight.delete(targetPaperId);
    }
  }

  async function downloadSideBySide({ paperId }) {
    await ready;
    const record = jobs.get(cleanString(paperId));
    if (!record?.jobId) throw new Error('RetainPDF 任务缺少 job_id，无法下载双栏对照 PDF');
    assertValidRetainPdfJobId(record.jobId);
    const detected = await ensureFn();
    if (!detected.running || !detected.apiBase) throw new Error('RetainPDF 服务未运行');
    return downloadSideBySideForRecord(record, detected.apiBase);
  }

  if (context && typeof context === 'object') {
    context.getActiveRetainPdfPaperIds = () => [...jobs.values()]
      .filter((record) => isActiveStatus(record.status))
      .map((record) => record.paperId);
  }

  return {
    retainpdf_get_status: getStatus,
    retainpdf_start_translation: startTranslation,
    retainpdf_cancel_translation: cancelTranslation,
    retainpdf_get_translation: getTranslation,
    retainpdf_get_stage_actions: getStageActions,
    retainpdf_retry_stage: retryStage,
    retainpdf_download_side_by_side: downloadSideBySide,
  };
}

module.exports = {
  RETAINPDF_EVENT,
  RETAINPDF_HEALTH_TIMEOUT_MS,
  RETAINPDF_CAPABILITIES_TIMEOUT_MS,
  RETAINPDF_CAPABILITIES_CACHE_TTL_MS,
  RETAINPDF_MAX_ATTACH_ATTEMPTS,
  RETAINPDF_MAX_DOWNLOAD_BYTES,
  RETAINPDF_MAX_JSON_BYTES,
  assertValidRetainPdfJobId,
  buildRetainPdfJobPayload,
  cancelRetainPdfJob,
  clearCapabilitiesCache,
  createRetainPdfIntegration,
  detectRetainPdf,
  downloadRetainPdf,
  downloadRetainPdfEndpoint,
  ensureRetainPdfRunning,
  extractRetainPdfProgress,
  findRetainPdfExecutable,
  getRetainPdfJob,
  isEncryptedRetainPdfCredential,
  isValidRetainPdfJobId,
  nonNegativeInteger,
  probeRetainPdf,
  requestJson,
  resolveRetainPdfDownloadPath,
  safeJobFileToken,
  createRetainPdfJob,
  getRetainPdfStageActions,
  retryRetainPdfStage,
  downloadRetainPdfSideBySide,
  stableIdempotencyKey,
  publicRetainPdfConfig,
  isStaleActiveRecord,
  normalizeApiBase,
  normalizeRetainPdfDesktopConfig,
  syntheticDesktopConfigFromCapabilities,
};
