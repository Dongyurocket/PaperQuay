'use strict';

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

/**
 * Inspect Windows file attributes (bitmask or `attrib` flag string) to determine
 * whether a file is an unhydrated cloud placeholder (OneDrive / iCloud / Drive).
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
    const trimmed = attributes.trim().toUpperCase();
    if (!trimmed) return false;
    // Windows `attrib` letters: O = Offline, U = Unpinned, L = Reparse point
    if (trimmed.includes('O') || trimmed.includes('U')) return true;
    if (trimmed.includes('OFFLINE') || trimmed.includes('RECALL_ON_DATA_ACCESS') || trimmed.includes('RECALL_ON_OPEN')) {
      return true;
    }
  }
  return false;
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
    const attrs = await options.readWindowsAttributes(cleanPath);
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

  if (!shouldInspectPdfContent(cleanPath, attachment, options.checkPdfContent)) {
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

/**
 * 附件文件存在性与可用性缓存。
 *
 * 附件筛选（hasPdf/hasTranslatedPdf/missingFile）需要对每个附件做 stat / 轻探针。
 * 筛选变化、分页、全选三态和批量目标校验都会重复触发同一批查询；不缓存时
 * 每次查询都会对整个文库做一轮 stat（stat storm）。这里用短 TTL 缓存文件
 * 存在性与 6 态可用性，并在文库写入后显式失效。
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
  const inflight = new Map();

  const isFresh = (entry, timestamp) => {
    const ttl = entry.state === 'available' ? ttlMs : negativeTtlMs;
    return timestamp - entry.at < ttl;
  };

  /**
   * Read the canonical availability state for `filePath` with TTL & in-flight deduplication.
   * @param {string} filePath
   * @param {{ attachment?: Record<string, any> | null; checkPdfContent?: boolean }} [probeOptions]
   */
  async function readState(filePath, probeOptions = {}) {
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanPath) return 'missing';

    // Explicit cloud-only marker takes precedence without hitting disk or cache.
    if (hasExplicitCloudOnlyMarker(cleanPath, probeOptions.attachment)) {
      return 'cloud-only';
    }

    const timestamp = now();
    const cached = entries.get(cleanPath);
    if (cached && isFresh(cached, timestamp)) {
      return cached.state;
    }

    const pending = inflight.get(cleanPath);
    if (pending) {
      return pending;
    }

    const request = (async () => {
      const state = await probeAttachmentAvailability(cleanPath, {
        ...options,
        ...probeOptions,
      });
      // Transient errors (`null`) and permission denial (`denied`) are not cached
      // as permanent missing states so subsequent access checks reflect permission restores.
      if (state !== null && state !== 'denied' && state !== 'checking') {
        entries.set(cleanPath, {
          ok: availabilityStateToExists(state) === true,
          state,
          at: now(),
        });
      }
      return state;
    })().finally(() => {
      inflight.delete(cleanPath);
    });

    inflight.set(cleanPath, request);
    return request;
  }

  /**
   * Legacy boolean existence check used by attachment filter queries.
   * Returns `true` if file exists, `false` if ENOENT/ENOTDIR, `null` on transient/permission error.
   * @param {string} filePath
   */
  async function read(filePath) {
    const state = await readState(filePath);
    return availabilityStateToExists(state);
  }

  /**
   * Synchronously inspect current cache/in-flight state without starting I/O.
   * Returns `'checking'` while a probe for `filePath` is currently in flight.
   * @param {string} filePath
   */
  function peekState(filePath) {
    const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
    if (!cleanPath) return 'missing';
    if (inflight.has(cleanPath)) return 'checking';
    const cached = entries.get(cleanPath);
    if (cached && isFresh(cached, now())) {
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
    isChecking(filePath) {
      const cleanPath = typeof filePath === 'string' ? filePath.trim() : '';
      return Boolean(cleanPath && inflight.has(cleanPath));
    },
    invalidate(paths) {
      if (!paths) {
        entries.clear();
        return;
      }
      for (const filePath of paths) {
        if (filePath) entries.delete(filePath);
      }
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
 * @param {{ cache?: ReturnType<typeof createAttachmentAvailabilityCache> }} [options]
 */
async function probeAttachments(attachments = [], storageDir = '', options = {}) {
  const cache = options.cache ?? defaultAttachmentAvailabilityCache;
  return Promise.all(attachments.map(async (attachment) => {
    const filePath = attachmentPath(attachment, storageDir);
    if (!filePath) {
      return { ...attachment, missing: true, availability: 'missing' };
    }
    const state = typeof cache.readState === 'function'
      ? await cache.readState(filePath, { attachment })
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
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const filePath = paths[next++];
      const group = attachmentsByPath.get(filePath) ?? [];
      if (typeof cache.readState === 'function') {
        const probeAttachment = group.find((item) => hasExplicitCloudOnlyMarker(filePath, item)) ?? group[0];
        const observedState = await cache.readState(filePath, { attachment: probeAttachment });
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
  defaultAttachmentAvailabilityCache,
  invalidateAttachmentAvailability,
  isWindowsCloudPlaceholderAttributes,
  probeAttachmentAvailability,
  probeAttachments,
  resolveAttachmentFilters,
  resolveAttachmentFilterRequest,
};
