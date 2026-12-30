'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { safeRealpathSync, isWithinRoot } = require('../shared/pathUtils.cjs');
const {
  formatPdfJsAssetDirUrl,
  resolvePdfJsRuntime,
} = require('../pdfJsAssets.cjs');
const { hasUnsafePathSyntax, isUncPath } = require('./pathPolicy.cjs');
const {
  DEFAULT_PDF_RANGE_CHUNK_SIZE,
  createFileHandleRangeTransport,
  joinPdfTextItems,
} = require('./pdfMetadataCommands.cjs');

const RULE_VERSION = 2;
const MAX_PDF_QUALITY_BYTES = 96 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;
const cache = new Map();
const searches = new WeakMap();

/** @type {Map<string, Promise<any>>} */
const pdfJsModulePromises = new Map();

/** @param {unknown} value */
const normalize = (value) => String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** @param {string | null | undefined} text */
const doiOf = (text) => text?.match(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/i)?.[0].replace(/[.,;]+$/, '').toLowerCase() || null;

/** @param {string} text */
const headingOf = (text) => text.split(/\b(?:references|bibliography)\b|参考文献/i)[0].slice(0, 3000);

/** @param {string} text */
const stripDoisAndUrls = (text) => text
  .replace(/\bhttps?:\/\/\S+/gi, ' ')
  .replace(/\b10\.\d{4,9}\/[-._;()/:a-z0-9]+/gi, ' ');

/**
 * Extract an author-like byline from the front-page heading text.
 * @param {string} heading
 * @param {string | null | undefined} paperTitle
 * @returns {string | null}
 */
function extractAuthorFromHeading(heading, paperTitle) {
  const normalizedTitle = normalize(paperTitle);
  const lines = heading
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  for (let i = 0; i < Math.min(lines.length, 8); i += 1) {
    const line = lines[i];
    if (/^(?:abstract|summary|introduction|keywords|doi|copyright|received|accepted|published|摘要|关键词)\b/i.test(line)) {
      break;
    }
    if (normalizedTitle && normalize(line) === normalizedTitle) continue;
    if (/^(?:preprint|cover\s+(?:page|sheet)|supplementary|entire\s+issue|table\s+of\s+contents|journal\b|proceedings\b|vol(?:ume)?\.|fixture\s+marker|section\b|downloaded\s+from)/i.test(line)) {
      continue;
    }

    const explicit = line.match(/^(?:authors?|by)\s*[:：]?\s*(.{3,140})$/i);
    if (explicit) {
      const candidate = explicit[1].trim();
      if (candidate && !/\d{4}/.test(candidate)) return candidate;
    }

    if (line.length < 4 || line.length > 140) continue;
    if (/\d/.test(line)) continue;
    if (/\b(?:journal|university|department|institute|laboratory|college|propulsion|engineering|propellers?|abstract|references|material|sheet)\b/i.test(line)) {
      continue;
    }

    const latinByline = /^[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){1,3}(?:\s*(?:,|;|and|&)\s*[A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){1,3})*$/;
    if (latinByline.test(line)) {
      return line;
    }
  }
  return null;
}

/** @param {string | null | undefined} raw */
function sanitizeMetadataAuthor(raw) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length < 2) return null;
  if (/^(?:admin|administrator|user|unknown|anonymous|author|owner|microsoft|adobe|latex|pdftex|xelatex|word|acrobat)$/i.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Parse an electronic article number from `paper.pages` when it is not a numeric start-end range.
 * Examples: `e1042`, `104523`, `Article e1042`, `e101`.
 * @param {string | null | undefined} pagesValue
 * @returns {string | null}
 */
function parseExpectedArticleNumber(pagesValue) {
  const raw = String(pagesValue ?? '').trim();
  if (!raw) return null;
  if (/^\d+\s*[-–—‑]\s*\d+$/.test(raw)) return null;
  const match = raw.match(/^(?:(?:article|art\.?|paper|elocation(?:-id)?|no\.?)\s*[:#]?\s*)?([a-z]{1,4}\d{2,8}[a-z]?|\d{5,8}[a-z]?)$/i);
  return match ? match[1] : null;
}

/**
 * Extract an electronic article number from front-page heading text.
 * @param {string} heading
 * @param {string | null} expectedArticleNumber
 * @returns {string | null}
 */
function extractArticleNumber(heading, expectedArticleNumber) {
  const cleaned = stripDoisAndUrls(heading);
  const explicit = cleaned.match(/\b(?:article(?:\s+(?:number|no\.?|id))?|art\.?\s*(?:no\.?)?|elocation(?:-id)?|paper\s+no\.?)\s*[:#]?\s*([a-z]{0,4}\d{3,8}[a-z]?)\b/i);
  if (explicit?.[1]) return explicit[1];

  if (expectedArticleNumber) {
    const escaped = expectedArticleNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const direct = cleaned.match(new RegExp(`\\b(${escaped})\\b`, 'i'));
    if (direct?.[1]) return direct[1];
  }

  const standaloneAlphaNum = cleaned.match(/\b(e\d{3,8}|[a-z]{1,2}\d{4,8})\b/i);
  if (standaloneAlphaNum?.[1]) return standaloneAlphaNum[1];

  return null;
}

/**
 * @param {Record<string, any>} paper
 * @param {{ pages: Array<{ pageNumber: number; text: string }>; pageCount: number; title?: string; author?: string; producer?: string }} sample
 */
function classifyPdf(paper, sample) {
  const { pages, pageCount } = sample;
  const first = pages[0] ?? { pageNumber: 1, text: '' };
  const last = pages.at(-1) ?? first;
  const cover = /^(?:cover (?:page|sheet)\b|封面)/i.test(first.text.trim());
  const front = cover && pages[1]?.pageNumber === 2 ? pages[1] : first;
  const heading = headingOf(front.text);
  /** @type {Array<{ field: string; page: number | null; expected: string; actual: string; conflict: boolean }>} */
  const evidence = [];

  /**
   * @param {string} field
   * @param {number | null} page
   * @param {unknown} expected
   * @param {unknown} actual
   * @param {boolean} [conflict]
   */
  function add(field, page, expected, actual, conflict = false) {
    evidence.push({ field, page, expected: String(expected ?? ''), actual: String(actual ?? ''), conflict });
  }

  const range = typeof paper.pages === 'string' ? paper.pages.match(/^\s*(\d+)\s*[-–—‑]\s*(\d+)\s*$/) : null;
  const expectedPageCount = range ? Number(range[2]) - Number(range[1]) + 1 : 0;
  const noText = !pages.some((page) => normalize(page.text));

  if (noText) {
    add('text', front.pageNumber, '', 'no-text', false);
    add('pages', null, expectedPageCount > 0 ? paper.pages : '', pageCount, false);
    if (sample.producer) add('producer', null, '', sample.producer);
    return { status: 'insufficient', reason: 'no-text', title: null, doi: null, evidence, version: null, articleNumber: null };
  }

  const collection = /^(?:entire issue|full issue|table of contents|合订本|本期目录)/i.test(heading.trim());
  if (collection) {
    add('collection', front.pageNumber, '', heading.split('\n')[0].slice(0, 100), false);
    add('pages', null, expectedPageCount > 0 ? paper.pages : '', pageCount, false);
    if (sample.producer) add('producer', null, '', sample.producer);
    const collectionTitle = sample.title || heading.split('\n')[0]?.trim().slice(0, 180) || null;
    return { status: 'insufficient', reason: 'collection', title: collectionTitle, doi: null, evidence, version: null, articleNumber: null };
  }

  const expectedDoi = doiOf(paper.doi);
  const doi = doiOf(heading) || doiOf(sample.title);
  const doiConflict = Boolean(expectedDoi && doi && doi !== expectedDoi);
  if (doi) add('doi', doiOf(heading) ? front.pageNumber : null, expectedDoi, doi, doiConflict);

  const target = normalize(paper.title);
  const printed = Boolean(target && normalize(heading).includes(target));
  const titleMatch = Boolean(printed || (target && normalize(sample.title) === target));
  const title = printed ? paper.title : sample.title || heading.split('\n')[0]?.trim().slice(0, 180) || null;
  const titleConflict = Boolean(target && sample.title && !titleMatch && !/^(untitled|microsoft word)/i.test(sample.title));
  if (title) add('title', printed || !sample.title ? front.pageNumber : null, paper.title, title, titleConflict);

  const version = heading.match(/\b(preprint|accepted manuscript|version of record|revised manuscript|arxiv)\b|预印本|录用稿/i)?.[0] || null;
  if (version) add('version', front.pageNumber, '', version);

  const normalizedHeading = normalize(heading);
  const normalizedMetaAuthor = normalize(sample.author);
  const expectedAuthors = Array.isArray(paper.authors)
    ? paper.authors
      .map((author) => {
        const family = String(author?.familyName ?? '').trim();
        const full = String(author?.name ?? '').trim();
        const label = family || full;
        if (!label) return null;
        const tokens = new Set();
        if (family) tokens.add(normalize(family));
        if (full) {
          tokens.add(normalize(full));
          const parts = full.split(/\s+/).filter(Boolean);
          const lastWord = parts.at(-1);
          if (lastWord && lastWord.length >= 2) tokens.add(normalize(lastWord));
        }
        return { label, tokens: [...tokens].filter(Boolean) };
      })
      .filter((entry) => entry !== null)
    : [];

  let matchedAuthorCount = 0;
  for (const author of expectedAuthors) {
    const inHeading = author.tokens.some((token) => normalizedHeading.includes(token));
    const inMeta = !inHeading && author.tokens.some((token) => normalizedMetaAuthor.includes(token));
    if (inHeading || inMeta) {
      matchedAuthorCount += 1;
      add('author', inHeading ? front.pageNumber : null, author.label, author.label, false);
    }
  }
  if (expectedAuthors.length > 0 && matchedAuthorCount === 0) {
    const headingAuthor = extractAuthorFromHeading(heading, paper.title);
    const metaAuthor = sanitizeMetadataAuthor(sample.author);
    const actualAuthor = headingAuthor || metaAuthor;
    if (actualAuthor) {
      add(
        'author',
        headingAuthor ? front.pageNumber : null,
        expectedAuthors.map((entry) => entry.label).join(', '),
        actualAuthor,
        true,
      );
    }
  }

  const headingNoIdentifiers = stripDoisAndUrls(heading);
  if (paper.year !== undefined && paper.year !== null && String(paper.year).trim()) {
    const expectedYear = String(paper.year).trim();
    const yearMatches = [...headingNoIdentifiers.matchAll(/\b(?:19|20)\d{2}\b/g)].map((m) => m[0]);
    if (yearMatches.length > 0) {
      const actualYear = yearMatches.find((value) => value === expectedYear) ?? yearMatches[0];
      add('year', front.pageNumber, expectedYear, actualYear, actualYear !== expectedYear);
    }
  }
  const volumeIssuePatterns = /** @type {const} */ ([
    ['volume', /\bvol(?:ume)?\.?\s*(\d+)\b/i],
    ['issue', /\b(?:issue|no)\.?\s*(\d+)\b/i],
  ]);
  for (const [field, pattern] of volumeIssuePatterns) {
    const match = headingNoIdentifiers.match(pattern);
    const value = match?.[1] ?? match?.[0];
    if (paper[field] !== undefined && paper[field] !== null && String(paper[field]).trim() && value) {
      add(field, front.pageNumber, paper[field], value, String(paper[field]).trim() !== value);
    }
  }

  const expectedArticleNumber = parseExpectedArticleNumber(paper.pages);
  const articleNumber = extractArticleNumber(heading, expectedArticleNumber);
  if (articleNumber) {
    const articleConflict = Boolean(
      expectedArticleNumber && expectedArticleNumber.toLowerCase() !== articleNumber.toLowerCase(),
    );
    add('article-number', front.pageNumber, expectedArticleNumber ?? '', articleNumber, articleConflict);
  }

  if (sample.producer) add('producer', null, '', sample.producer);

  let han = 0;
  let latin = 0;
  for (const { text, pageNumber } of pages) {
    const chinese = text.match(/\p{Script=Han}/gu)?.length ?? 0;
    const english = text.match(/[a-z]/gi)?.length ?? 0;
    if (chinese || english) add('Han/Latin', pageNumber, '', `${chinese}/${english}`);
    han += chinese;
    latin += english;
    if (pageNumber !== front.pageNumber && target && normalize(text.slice(0, 180)).includes(target)) {
      add('header', pageNumber, paper.title, paper.title);
    }
  }

  const isTranslation = han >= 12 && latin >= 24 && !/^zh/i.test(paper.language ?? '');
  const supplement = last.pageNumber === pageCount && /^(supplement(?:ary)?\b|补充材料)/i.test(last.text.trim());
  const counted = pageCount - Number(cover) - Number(supplement);
  const pageConflict = expectedPageCount > 0 && expectedPageCount !== counted;
  add('pages', null, expectedPageCount > 0 ? paper.pages : '', pageCount, pageConflict && !isTranslation);
  if (cover) add('cover', 1, '', 1);
  if (supplement) add('supplement', pageCount, '', pageCount);

  const tail = headingOf(last.text);
  const otherDoi = doiOf(tail);
  const extra = Boolean(
    last.pageNumber === pageCount && pageCount > 1 && !supplement && otherDoi
    && (expectedDoi || doi) && otherDoi !== (expectedDoi || doi) && /\babstract\b|摘要/i.test(tail),
  );
  if (extra) add('other-doi', pageCount, expectedDoi || doi, otherDoi, true);

  const biblioConflict = evidence.some((entry) =>
    entry.conflict && ['doi', 'author', 'year', 'volume', 'issue', 'article-number'].includes(entry.field),
  );

  let status = 'insufficient';
  if (doiConflict || biblioConflict) status = 'mismatch';
  else if (isTranslation) status = 'translation';
  else if (extra || pageConflict) status = 'page-anomaly';
  else if (titleMatch || (doi && doi === expectedDoi)) status = 'consistent';
  else if (titleConflict) status = 'mismatch';

  return { status, reason: null, title, doi, evidence, version, articleNumber };
}

/** @param {any} context @param {string} raw */
function checkedPath(context, raw) {
  if (!raw || !path.isAbsolute(raw) || isUncPath(raw) || hasUnsafePathSyntax(raw)) throw Error('denied');
  try {
    context.pathPolicy.assertReadAllowed(raw);
    const real = safeRealpathSync(raw);
    if (isUncPath(real)) throw Error('denied');
    context.pathPolicy.assertReadAllowed(real);
    return real;
  } catch (error) {
    throw Error(error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? 'missing' : 'denied');
  }
}

/**
 * @param {{ dataDir?: string | null }} [options]
 */
function resolveRuntime(options = {}) {
  return resolvePdfJsRuntime({
    baseDir: __dirname,
    appDir: path.join(__dirname, '..'),
    dataDir: options.dataDir ?? null,
  });
}

/**
 * @param {{ dataDir?: string | null }} [options]
 */
function loadPdfJs(options = {}) {
  const runtime = resolveRuntime(options);
  const modulePath = runtime.pdfModulePath;
  if (!modulePath) {
    return Promise.reject(new Error(
      'PDF quality inspection is unavailable: pdfjs-dist legacy build was not found.',
    ));
  }
  let pending = pdfJsModulePromises.get(modulePath);
  if (!pending) {
    pending = import(pathToFileURL(modulePath).href).catch((error) => {
      pdfJsModulePromises.delete(modulePath);
      throw error;
    });
    pdfJsModulePromises.set(modulePath, pending);
  }
  return pending;
}

/**
 * Stream a local PDF using FileHandle + PDFDataRangeTransport (no whole-file fs.readFile).
 * @template T
 * @param {string} filePath
 * @param {(ctx: { pdfDocument: any; fileSizeBytes: number; transport: any }) => Promise<T>} task
 * @param {{ onRangeRead?: (event: { begin: number; end: number; length: number }) => void; rangeChunkSize?: number; dataDir?: string | null }} [options]
 * @returns {Promise<T>}
 */
async function withStreamedPdfDocument(filePath, task, options = {}) {
  /** @type {import('node:fs/promises').FileHandle | null} */
  let fileHandle = null;
  /** @type {any} */
  let transport = null;
  /** @type {any} */
  let loadingTask = null;
  /** @type {any} */
  let pdfDocument = null;

  try {
    fileHandle = await fsp.open(filePath, 'r');
    const stat = await fileHandle.stat();
    if (!stat.isFile() || stat.size <= 0) throw Error('unreadable');
    if (stat.size > MAX_PDF_QUALITY_BYTES) throw Error('too-large');

    const rangeChunkSize = Number.isInteger(options.rangeChunkSize) && /** @type {number} */ (options.rangeChunkSize) > 0
      ? /** @type {number} */ (options.rangeChunkSize)
      : DEFAULT_PDF_RANGE_CHUNK_SIZE;
    const runtime = resolveRuntime({ dataDir: options.dataDir ?? null });
    const pdfjs = await loadPdfJs({ dataDir: options.dataDir ?? null });
    transport = createFileHandleRangeTransport(pdfjs, fileHandle, stat.size, {
      chunkSize: rangeChunkSize,
      onRangeRead: options.onRangeRead,
    });
    loadingTask = pdfjs.getDocument({
      range: transport,
      length: stat.size,
      rangeChunkSize,
      disableAutoFetch: true,
      disableStream: true,
      disableRange: false,
      isEvalSupported: false,
      verbosity: 0,
      cMapPacked: true,
      cMapUrl: formatPdfJsAssetDirUrl(runtime.cmapsDir),
      standardFontDataUrl: formatPdfJsAssetDirUrl(runtime.standardFontsDir),
    });
    pdfDocument = await loadingTask.promise;
    return await task({ pdfDocument, fileSizeBytes: stat.size, transport });
  } finally {
    try {
      if (pdfDocument) {
        await pdfDocument.destroy();
      } else if (loadingTask) {
        await loadingTask.destroy?.();
      }
    } catch {
      // Ignore PDF.js cleanup errors so primary failure surfaces cleanly.
    }
    if (transport) {
      await transport.drainPendingReads().catch(() => {});
    }
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
  }
}

/**
 * Compute lowercase SHA-256 hex digest using bounded chunked reads (never loads full file).
 * @param {string} filePath
 * @param {import('node:fs').Stats} beforeStat
 * @returns {Promise<string>}
 */
async function hashFileStreaming(filePath, beforeStat) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let totalBytes = 0;
  let handle = null;
  try {
    handle = await fsp.open(filePath, 'r');
    let offset = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead <= 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
      totalBytes += bytesRead;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
  const after = await fsp.stat(filePath);
  if (beforeStat.ino !== after.ino || beforeStat.mtimeMs !== after.mtimeMs || beforeStat.size !== totalBytes) {
    throw Error('changed');
  }
  return hash.digest('hex');
}

/**
 * Sample selected pages of a local PDF via range streaming.
 * @param {string} filePath
 * @param {'quick' | 'deep'} depth
 * @param {{ onRangeRead?: (event: { begin: number; end: number; length: number }) => void; dataDir?: string | null }} [options]
 */
async function samplePdf(filePath, depth, options = {}) {
  return withStreamedPdfDocument(filePath, async ({ pdfDocument }) => {
    const metadata = await pdfDocument.getMetadata().catch(() => null);
    const info = metadata?.info ?? {};
    const pageCount = Number.isInteger(pdfDocument.numPages) ? pdfDocument.numPages : 0;
    if (pageCount <= 0) throw Error('unreadable');
    const numbers = depth === 'deep'
      ? [1, Math.min(2, pageCount), Math.ceil(pageCount / 2), pageCount]
      : [1, Math.min(2, pageCount)];
    const pages = [];
    for (const pageNumber of new Set(numbers)) {
      const page = await pdfDocument.getPage(pageNumber);
      try {
        const content = await page.getTextContent();
        pages.push({ pageNumber, text: joinPdfTextItems(content.items).slice(0, 16000) });
      } finally {
        page.cleanup();
      }
    }
    return {
      pages,
      pageCount,
      title: typeof info.Title === 'string' ? info.Title.slice(0, 300) : undefined,
      author: typeof info.Author === 'string' ? info.Author.slice(0, 300) : undefined,
      producer: typeof info.Producer === 'string' ? info.Producer.slice(0, 160) : undefined,
    };
  }, options);
}

/** @param {Record<string, any>} paper */
function primaryOf(paper) {
  const originals = paper.attachments.filter((/** @type {any} */ item) => item.kind === 'pdf');
  if (paper.primaryAttachmentId !== undefined) {
    return originals.find((/** @type {any} */ item) => item.id === paper.primaryAttachmentId);
  }
  if (originals.length > 1) throw Error('ambiguous');
  return originals[0];
}

/**
 * Build cache key from `(fileFingerprint, metadataVersion, ruleVersion)`.
 * @param {string} fileFingerprint
 * @param {Record<string, any>} paper
 * @param {'quick' | 'deep'} depth
 */
function buildCacheKey(fileFingerprint, paper, depth) {
  const metadataVersion = [
    paper.id,
    paper.updatedAt,
    paper.sourceRevision,
    paper.title,
    paper.doi,
    paper.authors,
    paper.year,
    paper.volume,
    paper.issue,
    paper.pages,
    paper.language,
  ];
  return JSON.stringify([fileFingerprint, metadataVersion, RULE_VERSION, depth]);
}

/**
 * @param {any} context
 * @param {Record<string, any>} paper
 * @param {string} file
 * @param {'quick' | 'deep'} depth
 * @param {Record<string, any> | null} [attachment]
 */
async function inspectFile(context, paper, file, depth, attachment = null) {
  const real = checkedPath(context, file);
  if (path.extname(real).toLowerCase() !== '.pdf') throw Error('denied');
  const stat = await fsp.stat(real);
  if (!stat.isFile()) throw Error('unreadable');
  if (stat.size > MAX_PDF_QUALITY_BYTES) throw Error('too-large');
  const contentHash = await hashFileStreaming(real, stat);
  const fileFingerprint = `${contentHash}:${stat.size}`;
  const key = buildCacheKey(fileFingerprint, paper, depth);
  if (!cache.has(key)) {
    const sample = await samplePdf(real, depth, {
      onRangeRead: context?.onRangeRead,
      dataDir: context?.appPaths?.dataDir ?? null,
    });
    const afterSample = await fsp.stat(real);
    if (stat.ino !== afterSample.ino || stat.mtimeMs !== afterSample.mtimeMs || stat.size !== afterSample.size) {
      throw Error('changed');
    }
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(key, { ...classifyPdf(paper, sample), pageCount: sample.pageCount });
  }
  const { version, articleNumber: _articleNumber, ...result } = structuredClone(cache.get(key));
  const duplicate = (paper.attachments ?? []).some(
    (/** @type {any} */ item) => item.id !== attachment?.id && item.contentHash?.toLowerCase() === contentHash,
  ) || Boolean(
    context.store.getDatabase?.().prepare(
      'SELECT 1 FROM attachments WHERE LOWER(content_hash) = ? AND id <> ? LIMIT 1',
    ).get(contentHash, attachment?.id ?? ''),
  );
  if (duplicate) {
    result.evidence.push({ field: 'duplicate', page: null, expected: '', actual: contentHash, conflict: false });
    if (['consistent', 'insufficient'].includes(result.status)) result.status = 'duplicate';
  }
  if (/^[a-f0-9]{64}$/i.test(attachment?.contentHash ?? '') && attachment.contentHash.toLowerCase() !== contentHash) {
    result.evidence.push({ field: 'hash', page: null, expected: attachment.contentHash, actual: contentHash, conflict: true });
    result.reason = 'changed';
    result.status = 'mismatch';
  }
  const item = { ...result, paperId: paper.id, attachmentId: attachment?.id ?? null, contentHash, fileName: path.basename(real) };
  return { item, version, fileSize: stat.size };
}

/** @param {any} request @param {string[]} fields */
function pagination(request, fields) {
  if (!request || typeof request !== 'object' || Object.keys(request).some((key) => ![...fields, 'cursor', 'limit'].includes(key))) {
    throw Error('Invalid PDF quality request');
  }
  const { cursor = 0, limit = 10 } = request;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw Error('Invalid PDF quality pagination');
  }
  return { cursor, end: cursor + limit };
}

/** @param {any} error */
function failure(error) {
  return ['missing', 'denied', 'too-large', 'ambiguous', 'unknown-paper', 'changed'].includes(error?.message)
    ? error.message
    : 'unreadable';
}

/** @param {unknown} id */
const validId = (id) => typeof id === 'string' && Boolean(id.trim()) && id.length <= 256;

/** @param {any} context @param {any} request @param {{ savePageCount?: boolean }} options */
async function inspectPdfIdentity(context, request, options = {}) {
  const { cursor, end } = pagination(request, ['paperIds', 'depth']);
  const { paperIds, depth = 'quick' } = request;
  if (!Array.isArray(paperIds) || !paperIds.length || paperIds.length > 500 || !paperIds.every(validId)
      || !['quick', 'deep'].includes(depth)) {
    throw Error('Invalid PDF identity request');
  }
  const items = [];
  for (const paperId of paperIds.slice(cursor, end)) {
    let attachment;
    try {
      const paper = context.store.getPaper(paperId);
      if (!paper) throw Error('unknown-paper');
      attachment = primaryOf(paper);
      if (!attachment?.storedPath) throw Error('missing');
      const { item } = await inspectFile(context, paper, attachment.storedPath, depth, attachment);
      if (options.savePageCount && item.pageCount > 0 && item.reason !== 'changed') {
        context.store.getDatabase?.().prepare(`
          UPDATE attachments SET page_count=?
          WHERE id=? AND paper_id=? AND kind='pdf' AND stored_path=? AND content_hash IS ?
            AND (page_count IS NULL OR page_count=?)
            AND EXISTS (SELECT 1 FROM paper_pdf_sources WHERE paper_id=? AND primary_attachment_id=? AND source_revision=?)
        `).run(item.pageCount, attachment.id, paper.id, attachment.storedPath, attachment.contentHash ?? null, attachment.pageCount ?? null,
          paper.id, attachment.id, paper.sourceRevision ?? 0);
      }
      items.push(item);
    } catch (error) {
      items.push({
        paperId,
        attachmentId: attachment?.id ?? null,
        fileName: attachment?.fileName ?? '',
        contentHash: null,
        pageCount: null,
        title: null,
        doi: null,
        reason: failure(error),
        status: 'insufficient',
        evidence: [],
      });
    }
  }
  return { items, total: paperIds.length, nextCursor: end < paperIds.length ? end : null };
}

/**
 * Scan authorized directory for `.pdf` files and compute a lightweight `directoryFingerprint`
 * (SHA-256 of sorted relative paths + sizes + mtimes) for fast resume validation.
 * @param {any} context
 * @param {string} root
 * @param {'local' | 'zotero'} source
 */
async function scanDirectory(context, root, source) {
  const folders = [root];
  /** @type {string[]} */
  const files = [];
  /** @type {Array<{ file: string; rel: string; size: number; mtimeMs: number }>} */
  const fingerprintEntries = [];
  const warnings = new Set();
  let count = 0;
  for (const folder of folders) {
    try {
      const real = checkedPath(context, folder);
      if (!isWithinRoot(real, root)) throw Error('denied');
      const dir = await fsp.opendir(real);
      for await (const entry of dir) {
        if (++count > 10000) break;
        const file = path.join(real, entry.name);
        if (entry.isDirectory() && (source === 'local' || folder === root)) folders.push(file);
        if (entry.isFile() && /\.pdf$/i.test(entry.name)) {
          files.push(file);
          try {
            const st = await fsp.stat(file);
            fingerprintEntries.push({
              file,
              rel: path.relative(root, file).replace(/\\/g, '/'),
              size: st.size,
              mtimeMs: Math.trunc(st.mtimeMs),
            });
          } catch {
            fingerprintEntries.push({
              file,
              rel: path.relative(root, file).replace(/\\/g, '/'),
              size: -1,
              mtimeMs: -1,
            });
          }
        }
      }
    } catch (error) {
      if (folder === root) throw Error(failure(error));
      warnings.add(failure(error));
    }
    if (count > 10000) {
      warnings.add('truncated');
      break;
    }
  }
  files.sort();
  fingerprintEntries.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const directoryFingerprint = createHash('sha256')
    .update(JSON.stringify(fingerprintEntries.map((entry) => [entry.rel, entry.size, entry.mtimeMs])))
    .digest('hex');
  return { files, notices: [...warnings], directoryFingerprint };
}

/** @param {any} context @param {any} request */
async function findPdfCandidates(context, request) {
  const { cursor, end } = pagination(request, ['paperId', 'directory', 'source']);
  const { paperId, directory, source = 'local' } = request;
  if (!validId(paperId) || typeof directory !== 'string' || !['local', 'zotero'].includes(source)) {
    throw Error('Invalid PDF candidate request');
  }
  const paper = context.store.getPaper(paperId);
  if (!paper) throw Error('unknown-paper');
  const root = checkedPath(context, directory);
  // Keep numeric offsets stable while files are added. Reauthorize every page and file.
  const plans = searches.get(context.store) ?? new Map();
  searches.set(context.store, plans);
  const key = JSON.stringify([paperId, root, source]);
  let plan = cursor > 0 && plans.get(key);
  if (!plan) {
    plan = { ...(await scanDirectory(context, root, source)), updatedAt: paper.updatedAt };
    if (plans.size >= 4) plans.delete(plans.keys().next().value);
    plans.set(key, plan);
  }
  if (plan.updatedAt !== paper.updatedAt) throw Error('PAPER_CONFLICT');
  const { files, notices, directoryFingerprint } = plan;
  const warnings = new Set(notices);
  const candidates = [];
  const seen = new Set();
  for (const sourcePath of files.slice(cursor, end)) {
    try {
      if (!isWithinRoot(checkedPath(context, sourcePath), root)) throw Error('denied');
      const { item, version, fileSize } = await inspectFile(context, paper, sourcePath, 'deep');
      if (seen.has(item.contentHash)) {
        warnings.add('duplicate');
        continue;
      }
      seen.add(item.contentHash);
      candidates.push({ ...item, version, fileSize, source, sourcePath });
    } catch (error) {
      warnings.add(failure(error));
    }
  }
  /** @type {Record<string, number>} */
  const rank = { consistent: 0, 'page-anomaly': 1, translation: 2, insufficient: 3, duplicate: 4, mismatch: 5 };
  candidates.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9));
  return {
    candidates,
    total: files.length,
    nextCursor: end < files.length ? end : null,
    warnings: [...warnings],
    directoryFingerprint,
  };
}

module.exports = {
  RULE_VERSION,
  inspectPdfIdentity,
  findPdfCandidates,
  classifyPdf,
  withStreamedPdfDocument,
};
