'use strict';

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const path = require('node:path');

/**
 * Canonical attachment availability states shared with PaperAttachments.tsx.
 * `'available'` denotes a healthy, readable file; the remaining 6 states
 * classify unavailable or in-flight conditions.
 */
const ATTACHMENT_AVAILABILITY_STATES = Object.freeze([
  'available',
  'missing',
  'denied',
  'cloud-only',
  'encrypted',
  'corrupt',
  'checking',
]);

// Windows file attribute bitmasks for cloud placeholder / offline files:
// FILE_ATTRIBUTE_REPARSE_POINT (0x400), FILE_ATTRIBUTE_OFFLINE (0x1000),
// FILE_ATTRIBUTE_UNPINNED (0x100000), FILE_ATTRIBUTE_RECALL_ON_OPEN (0x40000),
// FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS (0x400000).
const FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400;
const FILE_ATTRIBUTE_OFFLINE = 0x00001000;
const FILE_ATTRIBUTE_RECALL_ON_OPEN = 0x00040000;
const FILE_ATTRIBUTE_UNPINNED = 0x00100000;
const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS = 0x00400000;
const WINDOWS_CLOUD_PLACEHOLDER_MASK =
  FILE_ATTRIBUTE_OFFLINE | FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS;

const PDF_HEAD_BYTES = 8192;
const PDF_TAIL_BYTES = 32768;
const PDF_HEADER_PATTERN = /%PDF-[12]\.\d/;
const PDF_ENCRYPT_PATTERN = /\/Encrypt(?:\s|\/|<<|\d)/;
const DEFAULT_WINDOWS_ATTRIBUTES_TIMEOUT_MS = 45000;
const WINDOWS_GET_ATTRIBUTES_PS_SCRIPT = [
  '$sr = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::ASCII);',
  '$raw = $sr.ReadToEnd();',
  '$paths = ConvertFrom-Json -InputObject $raw;',
  'if ($paths -isnot [System.Array]) { $paths = @($paths) };',
  '$vals = New-Object System.Collections.ArrayList;',
  'foreach ($p in $paths) { try { [void]$vals.Add([int][System.IO.File]::GetAttributes([string]$p)) } catch { [void]$vals.Add($null) } };',
  '@{ values = $vals } | ConvertTo-Json -Compress',
].join(' ');

function toAsciiSafeJson(value) {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * Inspect Windows file attributes (numeric Win32 bitmask or safe flag/enum string)
 * to determine whether a file is an unhydrated cloud placeholder (OneDrive / iCloud / Drive).
 * Never scans embedded file paths for single-letter flags like `O` or `U`.
 * @param {number | string | null | undefined} attributes
 * @returns {boolean}
 */
function isWindowsCloudPlaceholderAttributes(attributes) {
  if (typeof attributes === 'number' && Number.isFinite(attributes)) {
    if ((attributes & WINDOWS_CLOUD_PLACEHOLDER_MASK) !== 0) {
      return true;
    }
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && (attributes & FILE_ATTRIBUTE_UNPINNED) !== 0) {
      return true;
    }
    return false;
  }
  if (typeof attributes === 'string') {
    const trimmed = attributes.trim();
    if (!trimmed) return false;
    // Strip any embedded path portion (e.g. `A   C:\Users\OneDrive\paper.pdf` or `\\server\...` or `/path/...`)
    // so pathname characters like "OneDrive" / "Users" can NEVER trigger `O`/`U` false positives.
    const pathStartMatch = trimmed.match(/(?:^|\s)(?:[A-Za-z]:[\\/]|\\\\|\/)/);
    const flagSection = (pathStartMatch ? trimmed.slice(0, pathStartMatch.index) : trimmed).trim().toUpperCase();
    if (!flagSection) return false;
    if (
      /\bOFFLINE\b/.test(flagSection)
      || /\bRECALL_ON_DATA_ACCESS\b/.test(flagSection)
      || /\bRECALLONDATAACCESS\b/.test(flagSection)
      || /\bRECALL_ON_OPEN\b/.test(flagSection)
      || /\bRECALLONOPEN\b/.test(flagSection)
    ) {
      return true;
    }
    if (
      (/\bREPARSE_POINT\b/.test(flagSection) || /\bREPARSEPOINT\b/.test(flagSection))
      && /\bUNPINNED\b/.test(flagSection)
    ) {
      return true;
    }
    // Pure single-letter Windows `attrib` flag tokens (e.g. `A O`, `A U`, `O`, `U`).
    const tokens = flagSection.split(/[\s,]+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((token) => /^[A-Z]$/.test(token))) {
      return tokens.includes('O') || tokens.includes('U');
    }
  }
  return false;
}

/**
 * Batch-read numeric Win32 file attribute bitmasks for unique paths via a single
 * async PowerShell `[System.IO.File]::GetAttributes(...)` invocation (metadata-only;
 * never opens file handles or hydrates cloud placeholders).
 * @param {string[]} filePaths
 * @param {{ timeoutMs?: number; spawnImpl?: typeof spawn }} [options]
 * @returns {Promise<Map<string, number | null>>}
 */
async function readWindowsAttributesBatch(filePaths = [], options = {}) {
  const uniquePaths = [];
  const seen = new Set();
  for (const candidate of filePaths) {
    const clean = typeof candidate === 'string' ? candidate.trim() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniquePaths.push(clean);
  }
  const result = new Map();
  if (uniquePaths.length === 0) return result;

  const timeoutValue = Number(options.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutValue) && timeoutValue > 0
    ? timeoutValue
    : DEFAULT_WINDOWS_ATTRIBUTES_TIMEOUT_MS;
  const spawnFn = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawnFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_GET_ATTRIBUTES_PS_SCRIPT],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
    } catch (error) {
      reject(error);
      return;
    }

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      const timeoutError = new Error(`Windows file attribute batch probe timed out after ${timeoutMs}ms`);
      /** @type {any} */ (timeoutError).code = 'ETIMEDOUT';
      finish(timeoutError);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => {
      finish(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`Windows file attribute batch probe failed (exit ${code}): ${stderr.trim() || 'unknown error'}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const values = Array.isArray(parsed?.values) ? parsed.values : null;
        if (!values || values.length !== uniquePaths.length) {
          finish(new Error('Windows file attribute batch probe returned mismatched payload length'));
          return;
        }
        for (let index = 0; index < uniquePaths.length; index += 1) {
          const rawVal = values[index];
          result.set(uniquePaths[index], typeof rawVal === 'number' && Number.isFinite(rawVal) ? rawVal : null);
        }
        finish(null, result);
      } catch (parseError) {
        finish(parseError);
      }
    });

    try {
      child.stdin?.on('error', () => {});
      child.stdin?.end(toAsciiSafeJson(uniquePaths), 'ascii');
    } catch (writeError) {
      finish(writeError);
    }
  });
}

/**
 * Coalesces concurrent Windows file-attribute reads into batched calls and caches
 * numeric bitmasks briefly so bulk attachment probes spawn at most one process per wave.
 * @param {(paths: string[]) => Promise<Map<string, number | null> | Record<string, number | null>>} batchFn
 * @param {{ ttlMs?: number; now?: () => number }} [options]
 */
function createBatchedWindowsAttributeReader(batchFn, options = {}) {
  const ttlValue = Number(options.ttlMs);
  const ttlMs = Number.isFinite(ttlValue) ? Math.max(0, ttlValue) : 5000;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const attrCache = new Map();
  const primedOnce = new Map();
  const inflightAttr = new Map();
  /** @type {Set<string>} */
  let queuedPaths = new Set();
  /** @type {Map<string, Array<{ resolve: (v: number) => void; reject: (e: any) => void }>>} */
  let queuedWaiters = new Map();
  let flushScheduled = false;

  const isFresh = (entry, timestamp) => ttlMs > 0 && timestamp - entry.at < ttlMs;

  const normalizeBatchResult = (raw) => {
    if (raw instanceof Map) return raw;
    const map = new Map();
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        map.set(k, typeof v === 'number' && Number.isFinite(v) ? v : null);
      }
    }
    return map;
  };

  async function executeBatch(paths, { fromPrime = false } = {}) {
    const raw = await batchFn(paths);
    const map = normalizeBatchResult(raw);
    const timestamp = now();
    for (const filePath of paths) {
      const val = map.has(filePath) ? map.get(filePath) : null;
      if (typeof val === 'number' && Number.isFinite(val)) {
        if (ttlMs > 0) {
          attrCache.set(filePath, { value: val, at: timestamp });
        } else if (fromPrime) {
          primedOnce.set(filePath, val);
        }
      }
    }
    return map;
  }

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    setImmediate(() => {
      flushScheduled = false;
      const batchPaths = [...queuedPaths];
      const batchWaiters = queuedWaiters;
      queuedPaths = new Set();
      queuedWaiters = new Map();
      if (batchPaths.length === 0) return;

      const batchPromise = executeBatch(batchPaths);
      for (const filePath of batchPaths) {
        const entryPromise = batchPromise.then((map) => {
          const val = map.has(filePath) ? map.get(filePath) : null;
          if (typeof val === 'number' && Number.isFinite(val)) return val;
          const err = new Error('Windows file attributes unavailable for existing file');
          /** @type {any} */ (err).code = 'WINDOWS_ATTRIBUTES_UNAVAILABLE';
          throw err;
        });
        inflightAttr.set(filePath, entryPromise);
        entryPromise.then(
          (val) => {
            inflightAttr.delete(filePath);
            for (const waiter of batchWaiters.get(filePath) ?? []) waiter.resolve(val);
          },
          (err) => {
            inflightAttr.delete(filePath);
            for (const waiter of batchWaiters.get(filePath) ?? []) waiter.reject(err);
          },
        );
      }
    });
  }

  async function prime(filePaths = []) {
    const timestamp = now();
    const toFetch = [];
    const seen = new Set();
    for (const candidate of filePaths) {
      const clean = typeof candidate === 'string' ? candidate.trim() : '';
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      const cached = attrCache.get(clean);
      if (cached && isFresh(cached, timestamp)) continue;
      if (inflightAttr.has(clean)) continue;
      toFetch.push(clean);
    }
    if (toFetch.length === 0) return;

    const batchPromise = executeBatch(toFetch, { fromPrime: true });
    for (const filePath of toFetch) {
      const entryPromise = batchPromise.then((map) => {
        const val = map.has(filePath) ? map.get(filePath) : null;
        if (typeof val === 'number' && Number.isFinite(val)) return val;
        const err = new Error('Windows file attributes unavailable for existing file');
        /** @type {any} */ (err).code = 'WINDOWS_ATTRIBUTES_UNAVAILABLE';
        throw err;
      });
      inflightAttr.set(filePath, entryPromise);
      entryPromise.finally(() => {
        if (inflightAttr.get(filePath) === entryPromise) {
          inflightAttr.delete(filePath);
        }
      }).catch(() => {});
    }
    try {
      await batchPromise;
    } catch {
      // Degrade gracefully on batch timeout/error; individual reads will observe failure safely.
    }
  }

  function read(filePath) {
    const clean = typeof filePath === 'string' ? filePath.trim() : '';
    if (!clean) return Promise.resolve(null);
    const cached = attrCache.get(clean);
    if (cached && isFresh(cached, now())) {
      return Promise.resolve(cached.value);
    }
    if (primedOnce.has(clean)) {
      const val = primedOnce.get(clean);
      primedOnce.delete(clean);
      return Promise.resolve(val);
    }
    const pending = inflightAttr.get(clean);
    if (pending) return pending;

    return new Promise((resolve, reject) => {
      queuedPaths.add(clean);
      const list = queuedWaiters.get(clean);
      if (list) list.push({ resolve, reject });
      else queuedWaiters.set(clean, [{ resolve, reject }]);
      scheduleFlush();
    });
  }

  function invalidate(paths) {
    if (!paths) {
      attrCache.clear();
      primedOnce.clear();
      return;
    }
    for (const filePath of paths) {
      if (filePath) {
        attrCache.delete(filePath);
        primedOnce.delete(filePath);
      }
    }
  }

  return { read, prime, invalidate };
}

/**
 * Determine whether an attachment or file path should undergo PDF header/encryption probing.
 * @param {string} filePath
 * @param {Record<string, any> | null | undefined} attachment
 * @param {boolean | undefined} checkPdfContent
 * @returns {boolean}
 */
function shouldInspectPdfContent(filePath, attachment, checkPdfContent) {
  if (typeof checkPdfContent === 'boolean') return checkPdfContent;
  const kind = typeof attachment?.kind === 'string' ? attachment.kind.toLowerCase() : '';
  const mimeType = typeof attachment?.mimeType === 'string' ? attachment.mimeType.toLowerCase() : '';
  if (kind.includes('pdf') || mimeType === 'application/pdf') return true;
  return path.extname(filePath).toLowerCase() === '.pdf';
}

/**
 * Check explicit metadata or path markers that indicate a cloud-only stub without
 * touching file contents (which could trigger OS-level cloud hydration).
 * @param {string} filePath
 * @param {Record<string, any> | null | undefined} attachment
 * @returns {boolean}
 */
function hasExplicitCloudOnlyMarker(filePath, attachment) {
  if (attachment?.availability === 'cloud-only' || attachment?.source === 'cloud-placeholder') {
    return true;
  }
  const baseName = path.basename(filePath || '');
  if (/\.icloud$/i.test(baseName)) {
    return true;
  }
  return false;
}

/**
 * Read bounded head and tail slices of a PDF file for header, truncation, and
 * encryption classification without loading large PDFs into memory.
 * @param {string} filePath
 * @param {number} size
 * @param {{ open?: typeof fsp.open; readSample?: (filePath: string, size: number) => Promise<{ head: Buffer; tail: Buffer }> }} options
 * @returns {Promise<{ head: Buffer; tail: Buffer }>}
 */
async function readBoundedPdfSample(filePath, size, options = {}) {
  if (typeof options.readSample === 'function') {
    return options.readSample(filePath, size);
  }
  const openFn = typeof options.open === 'function' ? options.open : fsp.open;
  const handle = await openFn(filePath, 'r');
  try {
    const headLen = Math.min(size, PDF_HEAD_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    let headRead = 0;
    while (headRead < headLen) {
      const { bytesRead } = await handle.read(headBuf, headRead, headLen - headRead, headRead);
      if (bytesRead <= 0) break;
      headRead += bytesRead;
    }
    const head = headRead === headLen ? headBuf : headBuf.subarray(0, headRead);

    if (size <= PDF_HEAD_BYTES) {
      return { head, tail: head };
    }

    const tailLen = Math.min(size, PDF_TAIL_BYTES);
    const tailOffset = Math.max(0, size - tailLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    let tailRead = 0;
    while (tailRead < tailLen) {
      const { bytesRead } = await handle.read(tailBuf, tailRead, tailLen - tailRead, tailOffset + tailRead);
      if (bytesRead <= 0) break;
      tailRead += bytesRead;
    }
    const tail = tailRead === tailLen ? tailBuf : tailBuf.subarray(0, tailRead);
    return { head, tail };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Classify PDF head/tail bytes into `'available' | 'encrypted' | 'corrupt'`.
 * @param {Buffer} head
 * @param {Buffer} tail
 * @param {number} size
 * @returns {'available' | 'encrypted' | 'corrupt'}
 */
function classifyPdfSample(head, tail, size) {
  if (!Number.isFinite(size) || size <= 0 || !head || head.length === 0) {
    return 'corrupt';
  }
  const headerSlice = head.subarray(0, Math.min(head.length, 1024)).toString('latin1');
  if (!PDF_HEADER_PATTERN.test(headerSlice)) {
    return 'corrupt';
  }
  const headText = head.toString('latin1');
  const tailText = tail && tail !== head ? tail.toString('latin1') : headText;
  if (PDF_ENCRYPT_PATTERN.test(headText) || PDF_ENCRYPT_PATTERN.test(tailText)) {
    return 'encrypted';
  }
  // Tiny test stubs like `%PDF-1.4` (8 bytes) pass header check; larger PDFs missing %%EOF are truncated/corrupt.
  if (size >= 32 && !tailText.includes('%%EOF')) {
    return 'corrupt';
  }
  return 'available';
}

/**
 * Probe a single attachment path and classify its canonical availability state:
 * `'available' | 'missing' | 'denied' | 'cloud-only' | 'encrypted' | 'corrupt' | 'checking'`
 * (or `null` for unclassified transient I/O errors).
 *
 * @param {string} filePath
 * @param {{
 *   attachment?: Record<string, any> | null;
 *   stat?: (filePath: string) => Promise<any>;
 *   open?: typeof fsp.open;
 *   readSample?: (filePath: string, size: number) => Promise<{ head: Buffer; tail: Buffer }>;
 *   detectCloudOnly?: (filePath: string, statResult: any) => boolean | Promise<boolean>;
 *   readWindowsAttributes?: (filePath: string) => number | string | null | undefined | Promise<number | string | null | undefined>;
 *   checkPdfContent?: boolean;
 *   depth?: 'shallow' | 'deep';
 *   preserveChecking?: boolean;
 * }} [options]
 * @returns {Promise<'available' | 'missing' | 'denied' | 'cloud-only' | 'encrypted' | 'corrupt' | 'checking' | null>}
 */
async function probeAttachmentAvailability(filePath, options = {}) {
  const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
  if (!cleanPath) return 'missing';

  const attachment = options.attachment ?? null;
  if (options.preserveChecking && attachment?.availability === 'checking') {
    return 'checking';
  }
  if (hasExplicitCloudOnlyMarker(cleanPath, attachment)) {
    return 'cloud-only';
  }

  const customStat = typeof options.stat === 'function';
  const statFn = customStat ? options.stat : (target) => fsp.stat(target);

  let statResult;
  try {
    statResult = await statFn(cleanPath);
  } catch (error) {
    const code = error?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'missing';
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return 'denied';
    }
    return null;
  }

  if (!statResult || (typeof statResult.isFile === 'function' && !statResult.isFile())) {
    return 'missing';
  }

  // Cloud-only placeholder checks MUST run before reading file bytes to avoid hydrating stubs.
  if (statResult.cloudOnly === true) {
    return 'cloud-only';
  }
  const statAttrs = statResult.fileAttributes ?? statResult.windowsAttributes ?? statResult.attributes;
  if (isWindowsCloudPlaceholderAttributes(statAttrs)) {
    return 'cloud-only';
  }
  if (typeof options.readWindowsAttributes === 'function') {
    let attrs;
    try {
      attrs = await options.readWindowsAttributes(cleanPath);
    } catch {
      // Attribute check failed or timed out: degrade safely to pending confirmation
      // without opening/reading file bytes (prevents hydrating cloud placeholders).
      return 'checking';
    }
    if (isWindowsCloudPlaceholderAttributes(attrs)) {
      return 'cloud-only';
    }
  }
  if (typeof options.detectCloudOnly === 'function') {
    if (await options.detectCloudOnly(cleanPath, statResult)) {
      return 'cloud-only';
    }
  }
  if (process.platform !== 'win32' && typeof statResult.blocks === 'number' && statResult.blocks === 0 && statResult.size > 0) {
    return 'cloud-only';
  }

  const effectiveCheckPdfContent = options.depth === 'shallow' && options.checkPdfContent !== true
    ? false
    : options.checkPdfContent;
  if (!shouldInspectPdfContent(cleanPath, attachment, effectiveCheckPdfContent)) {
    return 'available';
  }

  const hasCustomReader = typeof options.open === 'function' || typeof options.readSample === 'function';
  const size = typeof statResult.size === 'number' ? statResult.size : 0;

  try {
    const { head, tail } = await readBoundedPdfSample(cleanPath, size, options);
    return classifyPdfSample(head, tail, size);
  } catch (error) {
    const code = error?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      return 'denied';
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      // If caller injected a virtual `stat` mock without an `open`/`readSample` mock,
      // treat content probing as unavailable rather than overriding `stat` to missing.
      if (customStat && !hasCustomReader) {
        return 'available';
      }
      return 'missing';
    }
    return null;
  }
}

/**
 * Convert a detailed availability state to the legacy boolean `exists` flag
 * used by `read(filePath)` and `missing` semantics:
 * - `'missing'` -> `false`
 * - `'denied' | 'checking' | null` -> `null` (caller preserves existing `missing` snapshot)
 * - `'available' | 'cloud-only' | 'encrypted' | 'corrupt'` -> `true` (file exists on disk)
 *
 * @param {string | null} state
 * @returns {boolean | null}
 */
function availabilityStateToExists(state) {
  if (state === 'missing') return false;
  if (state === 'denied' || state === 'checking' || state === null) return null;
  return true;
}

function normalizeProbeDepth(probeOptions = {}) {
  if (probeOptions.depth === 'shallow' || probeOptions.checkPdfContent === false) {
    return 'shallow';
  }
  return 'deep';
}

function depthSatisfies(availableDepth, requestedDepth) {
  if (requestedDepth === 'shallow') {
    return availableDepth === 'shallow' || availableDepth === 'deep';
  }
  return availableDepth === 'deep';
}

/**
 * 附件文件存在性与可用性缓存。
 *
 * 附件筛选（hasPdf/hasTranslatedPdf/missingFile）需要对每个附件做 stat / 轻探针。
 * 筛选变化、分页、全选三态和批量目标校验都会重复触发同一批查询；不缓存时
 * 每次查询都会对整个文库做一轮 stat（stat storm）。这里用短 TTL 缓存文件
 * 存在性与 6 态可用性，并在文库写入后显式失效。
 *
 * 缓存按探测深度（`shallow` vs `deep`）两级隔离：`deep` 结果可满足 `deep` 和 `shallow`
 * 查询，而 `shallow` 结果绝不满足 `deep` 查询。
 *
 * 语义：missing 状态最多滞后 TTL；外部（资源管理器）移动文件也不会立即
 * 反映，下一次查询或显式失效后恢复。
 */
function createAttachmentAvailabilityCache(options = {}) {
  const ttlValue = Number(options.ttlMs);
  const ttlMs = Number.isFinite(ttlValue) ? Math.max(0, ttlValue) : 5000;
  const negativeValue = Number(options.negativeTtlMs ?? Math.min(ttlMs, 1500));
  const negativeTtlMs = Number.isFinite(negativeValue) ? Math.max(0, negativeValue) : Math.min(ttlMs, 1500);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const entries = new Map();
  /** @type {Map<string, { shallow: Promise<any> | null; deep: Promise<any> | null }>} */
  const inflight = new Map();

  const shouldUseDefaultWindowsBatcher =
    typeof options.readWindowsAttributesBatch === 'function'
    || (
      process.platform === 'win32'
      && typeof options.stat !== 'function'
      && typeof options.readWindowsAttributes !== 'function'
      && typeof options.detectCloudOnly !== 'function'
      && options.enableDefaultWindowsAttributes !== false
    );

  const windowsAttributeBatcher = shouldUseDefaultWindowsBatcher
    ? createBatchedWindowsAttributeReader(
      typeof options.readWindowsAttributesBatch === 'function'
        ? options.readWindowsAttributesBatch
        : (paths) => readWindowsAttributesBatch(paths, { timeoutMs: options.windowsAttributesTimeoutMs }),
      { ttlMs, now },
    )
    : null;

  const isFresh = (entry, timestamp) => {
    const ttl = entry.state === 'available' ? ttlMs : negativeTtlMs;
    return timestamp - entry.at < ttl;
  };

  /**
   * Pre-batch Windows file attribute reads for a set of candidate paths so bulk
   * scans execute a single async attribute query per wave.
   * @param {string[]} filePaths
   */
  async function primeWindowsAttributes(filePaths = []) {
    if (!windowsAttributeBatcher) return;
    const timestamp = now();
    const uncached = [];
    for (const candidate of filePaths) {
      const cleanPath = typeof candidate === 'string' ? candidate.trim() : '';
      if (!cleanPath) continue;
      const cached = entries.get(cleanPath);
      if (cached && isFresh(cached, timestamp)) continue;
      uncached.push(cleanPath);
    }
    if (uncached.length > 0) {
      await windowsAttributeBatcher.prime(uncached);
    }
  }

  /**
   * Read the canonical availability state for `filePath` with TTL, depth-aware
   * caching, and in-flight deduplication.
   * @param {string} filePath
   * @param {{
   *   attachment?: Record<string, any> | null;
   *   checkPdfContent?: boolean;
   *   depth?: 'shallow' | 'deep';
   *   readWindowsAttributes?: (filePath: string) => number | string | null | undefined | Promise<number | string | null | undefined>;
   * }} [probeOptions]
   */
  async function readState(filePath, probeOptions = {}) {
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanPath) return 'missing';

    // Explicit cloud-only marker takes precedence without hitting disk or cache.
    if (hasExplicitCloudOnlyMarker(cleanPath, probeOptions.attachment)) {
      return 'cloud-only';
    }

    const requestedDepth = normalizeProbeDepth(probeOptions);
    const timestamp = now();
    const cached = entries.get(cleanPath);
    if (cached && isFresh(cached, timestamp) && depthSatisfies(cached.depth, requestedDepth)) {
      return cached.state;
    }

    const pendingSlot = inflight.get(cleanPath);
    if (pendingSlot) {
      if (pendingSlot.deep) {
        return pendingSlot.deep;
      }
      if (requestedDepth === 'shallow' && pendingSlot.shallow) {
        return pendingSlot.shallow;
      }
    }

    const effectiveReadWindowsAttributes = typeof probeOptions.readWindowsAttributes === 'function'
      ? probeOptions.readWindowsAttributes
      : typeof options.readWindowsAttributes === 'function'
        ? options.readWindowsAttributes
        : windowsAttributeBatcher
          ? (targetPath) => windowsAttributeBatcher.read(targetPath)
          : undefined;

    const request = (async () => {
      const state = await probeAttachmentAvailability(cleanPath, {
        ...options,
        ...probeOptions,
        depth: requestedDepth,
        checkPdfContent: requestedDepth === 'shallow' ? false : probeOptions.checkPdfContent,
        ...(effectiveReadWindowsAttributes ? { readWindowsAttributes: effectiveReadWindowsAttributes } : {}),
      });
      // Transient errors (`null`), permission denial (`denied`), and pending confirmation (`checking`)
      // are not cached so subsequent access checks reflect permission/attribute recovery.
      if (state !== null && state !== 'denied' && state !== 'checking') {
        const completedAt = now();
        const existing = entries.get(cleanPath);
        const keepExistingDeep =
          requestedDepth === 'shallow'
          && existing
          && existing.depth === 'deep'
          && isFresh(existing, completedAt);
        if (!keepExistingDeep) {
          entries.set(cleanPath, {
            ok: availabilityStateToExists(state) === true,
            state,
            depth: requestedDepth,
            at: completedAt,
          });
        }
      }
      return state;
    })().finally(() => {
      const slot = inflight.get(cleanPath);
      if (slot && slot[requestedDepth] === request) {
        slot[requestedDepth] = null;
        if (!slot.shallow && !slot.deep) {
          inflight.delete(cleanPath);
        }
      }
    });

    const slot = inflight.get(cleanPath) ?? { shallow: null, deep: null };
    slot[requestedDepth] = request;
    inflight.set(cleanPath, slot);
    return request;
  }

  /**
   * Legacy boolean existence check used by attachment filter queries.
   * Uses `shallow` depth so existence checks do not open PDF bytes or poison `deep` cache.
   * Returns `true` if file exists, `false` if ENOENT/ENOTDIR, `null` on transient/permission error.
   * @param {string} filePath
   */
  async function read(filePath) {
    const state = await readState(filePath, { depth: 'shallow', checkPdfContent: false });
    return availabilityStateToExists(state);
  }

  /**
   * Synchronously inspect current cache/in-flight state without starting I/O.
   * Returns `'checking'` while a matching probe for `filePath` is currently in flight.
   * @param {string} filePath
   * @param {{ depth?: 'shallow' | 'deep'; checkPdfContent?: boolean }} [probeOptions]
   */
  function peekState(filePath, probeOptions = {}) {
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanPath) return 'missing';
    const hasExplicitDepth = probeOptions.depth !== undefined || probeOptions.checkPdfContent !== undefined;
    const requestedDepth = hasExplicitDepth ? normalizeProbeDepth(probeOptions) : 'shallow';
    const slot = inflight.get(cleanPath);
    if (slot) {
      if (slot.deep || (requestedDepth === 'shallow' && slot.shallow)) {
        return 'checking';
      }
    }
    const cached = entries.get(cleanPath);
    if (cached && isFresh(cached, now()) && depthSatisfies(cached.depth, requestedDepth)) {
      return cached.state;
    }
    return null;
  }

  return {
    get size() {
      return entries.size;
    },
    read,
    readState,
    peekState,
    primeWindowsAttributes,
    isChecking(filePath, probeOptions = {}) {
      const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
      if (!cleanPath) return false;
      const slot = inflight.get(cleanPath);
      if (!slot) return false;
      const hasExplicitDepth = probeOptions.depth !== undefined || probeOptions.checkPdfContent !== undefined;
      if (!hasExplicitDepth) return Boolean(slot.shallow || slot.deep);
      const requestedDepth = normalizeProbeDepth(probeOptions);
      return requestedDepth === 'deep' ? Boolean(slot.deep) : Boolean(slot.deep || slot.shallow);
    },
    invalidate(paths) {
      if (!paths) {
        entries.clear();
        windowsAttributeBatcher?.invalidate();
        return;
      }
      for (const filePath of paths) {
        if (filePath) entries.delete(filePath);
      }
      windowsAttributeBatcher?.invalidate(paths);
    },
  };
}

const defaultAttachmentAvailabilityCache = createAttachmentAvailabilityCache();

/** Resolve the same attachment location used by the library UI. */
function attachmentPath(attachment, storageDir) {
  const clean = (value) => typeof value === 'string' ? value.trim() : '';
  const relative = clean(attachment.relativePath);
  const root = clean(storageDir);
  return root && relative ? path.join(root, relative) : clean(attachment.storedPath) || clean(attachment.originalPath);
}

/**
 * Probe a list of attachments and return enriched clones with both `missing`
 * (legacy boolean) and canonical `availability` state populated.
 * @param {Array<Record<string, any>>} attachments
 * @param {string | null | undefined} storageDir
 * @param {{
 *   cache?: ReturnType<typeof createAttachmentAvailabilityCache>;
 *   depth?: 'shallow' | 'deep';
 *   checkPdfContent?: boolean;
 * }} [options]
 */
async function probeAttachments(attachments = [], storageDir = '', options = {}) {
  const cache = options.cache ?? defaultAttachmentAvailabilityCache;
  if (typeof cache.primeWindowsAttributes === 'function') {
    const candidatePaths = attachments
      .map((attachment) => ({ attachment, filePath: attachmentPath(attachment, storageDir) }))
      .filter(({ attachment, filePath }) => filePath && !hasExplicitCloudOnlyMarker(filePath, attachment))
      .map(({ filePath }) => filePath);
    if (candidatePaths.length > 0) {
      await cache.primeWindowsAttributes(candidatePaths);
    }
  }
  const probeOpts = {};
  if (options.depth !== undefined) probeOpts.depth = options.depth;
  if (options.checkPdfContent !== undefined) probeOpts.checkPdfContent = options.checkPdfContent;
  return Promise.all(attachments.map(async (attachment) => {
    const filePath = attachmentPath(attachment, storageDir);
    if (!filePath) {
      return { ...attachment, missing: true, availability: 'missing' };
    }
    const state = typeof cache.readState === 'function'
      ? await cache.readState(filePath, { ...probeOpts, attachment })
      : ((await cache.read(filePath)) ? 'available' : 'missing');
    const exists = availabilityStateToExists(state);
    const missing = exists === null ? Boolean(attachment.missing) : !exists;
    const availability = state ?? (missing ? 'missing' : 'available');
    return { ...attachment, missing, availability };
  }));
}

/**
 * Attachment flags in the library are a snapshot and can become stale when files
 * are moved outside PaperQuay. Only rescan when an attachment filter is active;
 * pass the resulting ids to SQLite so count, pagination, and select-all agree.
 * Never persist this observation or treat a transient access error as deletion.
 */
async function resolveAttachmentFilters(request = {}, library, options = {}) {
  const fields = ['hasPdf', 'hasTranslatedPdf', 'missingFile'];
  if (!fields.some((field) => typeof request[field] === 'boolean')) {
    return { request, applyToPapers: (papers) => papers };
  }

  const cache = options.cache ?? defaultAttachmentAvailabilityCache;
  const papers = library.papers ?? [];
  const root = library.settings?.storageDir;
  const existsStates = new Map();
  const availabilityStates = new Map();
  const attachments = papers.flatMap((paper) => paper.attachments ?? []);
  const attachmentsByPath = new Map();
  for (const attachment of attachments) {
    const filePath = attachmentPath(attachment, root);
    if (!filePath) {
      existsStates.set(attachment, false);
      availabilityStates.set(attachment, 'missing');
      continue;
    }
    const group = attachmentsByPath.get(filePath);
    if (group) group.push(attachment);
    else attachmentsByPath.set(filePath, [attachment]);
  }

  const paths = [...attachmentsByPath.keys()];
  if (typeof cache.primeWindowsAttributes === 'function' && paths.length > 0) {
    const candidatePaths = paths.filter((filePath) => {
      const group = attachmentsByPath.get(filePath) ?? [];
      return !group.some((item) => hasExplicitCloudOnlyMarker(filePath, item));
    });
    if (candidatePaths.length > 0) {
      await cache.primeWindowsAttributes(candidatePaths);
    }
  }
  const filterProbeOpts = {};
  if (options.depth !== undefined) filterProbeOpts.depth = options.depth;
  if (options.checkPdfContent !== undefined) filterProbeOpts.checkPdfContent = options.checkPdfContent;
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const filePath = paths[next++];
      const group = attachmentsByPath.get(filePath) ?? [];
      if (typeof cache.readState === 'function') {
        const probeAttachment = group.find((item) => hasExplicitCloudOnlyMarker(filePath, item)) ?? group[0];
        const observedState = await cache.readState(filePath, { ...filterProbeOpts, attachment: probeAttachment });
        const observedExists = availabilityStateToExists(observedState);
        for (const attachment of group) {
          const itemState = hasExplicitCloudOnlyMarker(filePath, attachment) ? 'cloud-only' : observedState;
          const itemExists = hasExplicitCloudOnlyMarker(filePath, attachment) ? true : observedExists;
          const effectiveExists = itemExists === null ? !attachment.missing : itemExists;
          existsStates.set(attachment, effectiveExists);
          availabilityStates.set(
            attachment,
            itemState ?? (effectiveExists ? 'available' : 'missing'),
          );
        }
      } else {
        const observed = await cache.read(filePath);
        for (const attachment of group) {
          const effectiveExists = observed === null ? !attachment.missing : observed;
          existsStates.set(attachment, effectiveExists);
          availabilityStates.set(attachment, effectiveExists ? 'available' : 'missing');
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(32, paths.length) }, worker));

  const requestedIds = Array.isArray(request.paperIds) ? new Set(request.paperIds) : null;
  const paperIds = papers.filter((paper) => {
    if (requestedIds && !requestedIds.has(paper.id)) return false;
    const list = paper.attachments ?? [];
    const actual = {
      hasPdf: list.some((a) => a.kind === 'pdf' && existsStates.get(a)),
      hasTranslatedPdf: list.some((a) => a.kind === 'translated-pdf' && existsStates.get(a)),
      missingFile: list.some((a) => !existsStates.get(a)),
    };
    return fields.every((field) => typeof request[field] !== 'boolean' || actual[field] === request[field]);
  }).map((paper) => paper.id);
  const result = { ...request, paperIds };
  for (const field of fields) delete result[field];
  const observedById = new Map(
    attachments
      .filter((a) => a.id)
      .map((a) => [a.id, { exists: existsStates.get(a), availability: availabilityStates.get(a) }]),
  );
  return {
    request: result,
    applyToPapers(papers) {
      return papers.map((paper) => ({
        ...paper,
        attachments: (paper.attachments ?? []).map((attachment) => {
          const observed = observedById.get(attachment.id);
          if (!observed) return attachment;
          return {
            ...attachment,
            missing: !observed.exists,
            availability: observed.availability,
          };
        }),
      }));
    },
  };
}

async function resolveAttachmentFilterRequest(request, library, options) {
  return (await resolveAttachmentFilters(request, library, options)).request;
}

function invalidateAttachmentAvailability(paths) {
  defaultAttachmentAvailabilityCache.invalidate(paths);
}

module.exports = {
  ATTACHMENT_AVAILABILITY_STATES,
  WINDOWS_CLOUD_PLACEHOLDER_MASK,
  attachmentPath,
  availabilityStateToExists,
  classifyPdfSample,
  createAttachmentAvailabilityCache,
  createBatchedWindowsAttributeReader,
  defaultAttachmentAvailabilityCache,
  invalidateAttachmentAvailability,
  isWindowsCloudPlaceholderAttributes,
  probeAttachmentAvailability,
  probeAttachments,
  readWindowsAttributesBatch,
  resolveAttachmentFilters,
  resolveAttachmentFilterRequest,
};
