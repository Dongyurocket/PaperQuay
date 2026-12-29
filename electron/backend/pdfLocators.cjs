'use strict';

const fs = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const { openSqliteWithTimeout, withTransaction } = require('./nodeSqlite.cjs');
const { hashFile } = require('./utils.cjs');
const { createPdfMetadataCommands } = require('./pdfMetadataCommands.cjs');

const GEOMETRY_TOLERANCE_PT = 2;
const FORMULA_RE = /[=$∫∑∏√≈≠≤≥±∞∂∇]|\\[a-zA-Z]{2,}|\^\{|_\{/;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
const LATIN_RE = /[a-z]/gi;

/** @type {ReadonlySet<string>} */
const UNRELIABLE_REASONS = new Set([
  'cross-page',
  'repeated-text',
  'formula',
  'short-excerpt',
  'scan-no-text',
  'bilingual-reflow',
  'geometry-mismatch',
]);

/** @type {ReadonlyArray<readonly [string, string]>} */
const LOCATOR_EVIDENCE_COLUMNS = [
  ['excerpt', 'TEXT'],
  ['candidate_context', 'TEXT'],
  ['page_label', 'TEXT'],
  ['match_type', 'TEXT'],
  ['geometry_json', 'TEXT'],
  ['original_attachment_id', 'TEXT'],
  ['original_page', 'INTEGER'],
  ['original_content_hash', 'TEXT'],
];

/**
 * Convert an anchor's stored location to a 1-based pageNumber (strict boundary conversion).
 * @param {any} anchor
 * @returns {number | null}
 */
function originalPage(anchor) {
  if (Number.isSafeInteger(anchor?.pdfLocation?.pageNumber) && anchor.pdfLocation.pageNumber >= 1) {
    return anchor.pdfLocation.pageNumber;
  }
  if (Number.isSafeInteger(anchor?.pageIndex) && anchor.pageIndex >= 0) {
    return anchor.pageIndex + 1;
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeHash(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
function normalized(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * @param {string} text
 * @param {RegExp} regex
 * @returns {number}
 */
function countMatches(text, regex) {
  if (!text) return 0;
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

/**
 * @param {any} anchor
 * @returns {boolean}
 */
function isAnchorCrossPage(anchor) {
  if (
    Number.isSafeInteger(anchor?.pageIndex)
    && Number.isSafeInteger(anchor?.pageEndIndex)
    && anchor.pageEndIndex !== anchor.pageIndex
  ) {
    return true;
  }
  if (
    Number.isSafeInteger(anchor?.pdfLocation?.pageNumber)
    && Number.isSafeInteger(anchor?.pdfLocation?.pageEndNumber)
    && anchor.pdfLocation.pageEndNumber !== anchor.pdfLocation.pageNumber
  ) {
    return true;
  }
  return false;
}

/**
 * @param {unknown} box
 * @returns {[number, number, number, number] | null}
 */
function normalizeBox(box) {
  if (!Array.isArray(box) || box.length !== 4) return null;
  const nums = box.map((v) => Number(v));
  return nums.every((v) => Number.isFinite(v))
    ? /** @type {[number, number, number, number]} */ ([nums[0], nums[1], nums[2], nums[3]])
    : null;
}

/**
 * @param {unknown} size
 * @returns {[number, number] | null}
 */
function normalizeSize(size) {
  if (!Array.isArray(size) || size.length !== 2) return null;
  const w = Number(size[0]);
  const h = Number(size[1]);
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0
    ? /** @type {[number, number]} */ ([w, h])
    : null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function normalizeRotation(value) {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return ((Math.trunc(num) % 360) + 360) % 360;
}

/**
 * @param {[number, number, number, number] | null} left
 * @param {[number, number, number, number] | null} right
 * @returns {boolean}
 */
function boxesDiffer(left, right) {
  if (!left || !right) return false;
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs(left[i] - right[i]) > GEOMETRY_TOLERANCE_PT) return true;
  }
  return false;
}

/**
 * @param {any} page
 * @returns {boolean}
 */
function pageHasGeometry(page) {
  if (!page || typeof page !== 'object') return false;
  return (
    (Number.isFinite(Number(page.width)) && Number(page.width) > 0
      && Number.isFinite(Number(page.height)) && Number(page.height) > 0)
    || (page.rotation !== undefined && page.rotation !== null && Number.isFinite(Number(page.rotation)))
    || Array.isArray(page.cropBox)
    || Array.isArray(page.mediaBox)
  );
}

/**
 * Compare anchor geometry (bboxPageSize / rotation / cropBox) against target page geometry.
 * @param {any} anchor
 * @param {any} page
 */
function comparePageGeometry(anchor, page) {
  if (!pageHasGeometry(page)) return null;

  const targetWidth = Number.isFinite(Number(page.width)) && Number(page.width) > 0 ? Number(page.width) : null;
  const targetHeight = Number.isFinite(Number(page.height)) && Number(page.height) > 0 ? Number(page.height) : null;
  /** @type {[number, number] | null} */
  const targetPageSize = targetWidth && targetHeight ? [targetWidth, targetHeight] : null;
  const targetRotation = normalizeRotation(page.rotation) ?? 0;
  const targetCropBox = normalizeBox(page.cropBox);
  const targetMediaBox = normalizeBox(page.mediaBox);

  const anchorPageSize = normalizeSize(anchor?.pdfLocation?.bboxPageSize);
  const anchorRotation = normalizeRotation(anchor?.pdfLocation?.rotation);
  const anchorCropBox = normalizeBox(anchor?.pdfLocation?.cropBox);

  const widthDelta = anchorPageSize && targetPageSize
    ? Number((targetPageSize[0] - anchorPageSize[0]).toFixed(2))
    : null;
  const heightDelta = anchorPageSize && targetPageSize
    ? Number((targetPageSize[1] - anchorPageSize[1]).toFixed(2))
    : null;

  const sizeMismatch = Boolean(
    anchorPageSize
    && targetPageSize
    && (Math.abs(anchorPageSize[0] - targetPageSize[0]) > GEOMETRY_TOLERANCE_PT
      || Math.abs(anchorPageSize[1] - targetPageSize[1]) > GEOMETRY_TOLERANCE_PT),
  );

  const rotationMismatch = anchorRotation !== null
    ? anchorRotation !== targetRotation
    : targetRotation !== 0;

  const cropBoxMismatch = anchorCropBox
    ? Boolean(targetCropBox && boxesDiffer(anchorCropBox, targetCropBox))
    : Boolean(
      targetCropBox
      && (
        Math.abs(targetCropBox[0]) > GEOMETRY_TOLERANCE_PT
        || Math.abs(targetCropBox[1]) > GEOMETRY_TOLERANCE_PT
        || (targetMediaBox && boxesDiffer(targetMediaBox, targetCropBox))
      ),
    );

  const mismatch = sizeMismatch || rotationMismatch || cropBoxMismatch;

  return {
    mismatch,
    anchorPageSize,
    targetPageSize,
    anchorRotation,
    targetRotation,
    anchorCropBox,
    targetCropBox,
    targetMediaBox,
    widthDelta,
    heightDelta,
    sizeMismatch,
    rotationMismatch,
    cropBoxMismatch,
  };
}

/**
 * Detect whether migrating this anchor across target pages involves bilingual / translated reflow.
 * @param {string} quote
 * @param {Array<any>} pages
 * @param {{ exact?: boolean; sourceKind?: string | null; targetKind?: string | null; targetVariant?: string | null }} [options]
 * @returns {boolean}
 */
function detectBilingualReflow(quote, pages, options = {}) {
  if (options.exact) return false;
  if (options.sourceKind === 'translated-pdf' || options.targetKind === 'translated-pdf') {
    return true;
  }
  if (options.targetVariant === 'standard' || options.targetVariant === 'sbs') {
    return true;
  }

  const combinedTarget = (Array.isArray(pages) ? pages : []).map((page) => String(page?.text || '')).join(' ');
  const targetCjk = countMatches(combinedTarget, CJK_RE);
  const targetLatin = countMatches(combinedTarget, LATIN_RE);
  const quoteCjk = countMatches(quote, CJK_RE);
  const quoteLatin = countMatches(quote, LATIN_RE);

  // CJK excerpt migrated into pure-Latin target (e.g., 29p bilingual -> 7p English original).
  if (quoteCjk >= 4 && targetCjk === 0 && targetLatin >= 40) {
    return true;
  }
  // Latin excerpt migrated into mixed CJK+Latin bilingual target.
  if (quoteCjk === 0 && quoteLatin >= 12 && targetCjk >= 20 && targetLatin >= 40) {
    return true;
  }
  // Target itself is heavily interleaved bilingual CJK + Latin.
  if (targetCjk >= 40 && targetLatin >= 80) {
    const ratio = targetCjk / (targetCjk + targetLatin);
    if (ratio >= 0.08 && ratio <= 0.85) {
      return true;
    }
  }
  return false;
}

/**
 * Match a note anchor against extracted target PDF pages.
 * Scans ALL occurrences across ALL pages (never returns early on duplicate matches)
 * and NEVER interpolates page numbers by total page ratio.
 *
 * @param {any} anchor
 * @param {Array<any>} pages
 * @param {boolean} exact
 * @param {{ sourceDetached?: boolean; sourceKind?: string | null; targetKind?: string | null; targetVariant?: string | null }} [options]
 */
function matchLocator(anchor, pages, exact, options = {}) {
  const safePages = Array.isArray(pages) ? pages : [];
  const rawExcerpt = String(anchor?.excerpt || '');
  const quote = normalized(rawExcerpt);
  const origPage = originalPage(anchor);
  /** @type {Set<string>} */
  const reasons = new Set();
  /** @type {Array<{ pageNumber: number; pageLabel: string | null; occurrenceIndex: number; pageMatchCount: number; context: string }>} */
  const choices = [];
  let totalOccurrences = 0;

  const hasPages = safePages.length > 0;
  const allPagesNoText = hasPages && safePages.every((page) => normalized(page?.text).length === 0);

  if (!quote || quote.length < 12) reasons.add('short-excerpt');
  if (FORMULA_RE.test(rawExcerpt) || FORMULA_RE.test(quote)) reasons.add('formula');
  if (isAnchorCrossPage(anchor)) reasons.add('cross-page');
  if (options.sourceDetached) reasons.add('source-detached');
  if (detectBilingualReflow(quote, safePages, { ...options, exact })) reasons.add('bilingual-reflow');

  /** @type {Map<number, any>} */
  const pageByNumber = new Map();
  for (const page of safePages) {
    if (Number.isSafeInteger(page?.pageNumber) && !pageByNumber.has(page.pageNumber)) {
      pageByNumber.set(page.pageNumber, page);
    }
  }

  if (exact) {
    const exactPage = origPage !== null ? pageByNumber.get(origPage) ?? null : null;
    if (exactPage) {
      const text = normalized(exactPage.text);
      if (text.length === 0 && quote.length > 0) {
        reasons.add('scan-no-text');
      }
      const idx = quote ? text.indexOf(quote) : -1;
      const context = idx >= 0
        ? text.slice(Math.max(idx - 60, 0), idx + Math.max(quote.length + 100, 160))
        : text.slice(0, 220);
      totalOccurrences = 1;
      choices.push({
        pageNumber: exactPage.pageNumber,
        pageLabel: typeof exactPage.pageLabel === 'string' && exactPage.pageLabel.trim() ? exactPage.pageLabel.trim() : null,
        occurrenceIndex: 0,
        pageMatchCount: 1,
        context,
      });
    } else if (allPagesNoText) {
      reasons.add('scan-no-text');
    }
  } else if (allPagesNoText) {
    reasons.add('scan-no-text');
  } else if (quote) {
    // Scan ALL occurrences on ALL pages without early return.
    for (const page of safePages) {
      const text = normalized(page?.text);
      if (!text) continue;
      /** @type {number[]} */
      const indices = [];
      let searchFrom = 0;
      while (searchFrom <= text.length - quote.length) {
        const idx = text.indexOf(quote, searchFrom);
        if (idx < 0) break;
        indices.push(idx);
        searchFrom = idx + Math.max(quote.length, 1);
      }
      if (indices.length === 0) continue;
      totalOccurrences += indices.length;
      const pageLabel = typeof page.pageLabel === 'string' && page.pageLabel.trim() ? page.pageLabel.trim() : null;
      for (let occ = 0; occ < indices.length; occ += 1) {
        const idx = indices[occ];
        choices.push({
          pageNumber: page.pageNumber,
          pageLabel,
          occurrenceIndex: occ,
          pageMatchCount: indices.length,
          context: text.slice(Math.max(idx - 60, 0), idx + Math.max(quote.length + 100, 160)),
        });
      }
    }

    if (totalOccurrences > 1) {
      reasons.add('repeated-text');
    }

    // Cross-page boundary detection: if no single page contains the full quote,
    // check adjacent page pairs so cross-page excerpts surface as manual candidates.
    if (choices.length === 0 && quote.length >= 12 && safePages.length >= 2) {
      for (let i = 0; i < safePages.length - 1; i += 1) {
        const leftPage = safePages[i];
        const rightPage = safePages[i + 1];
        const leftText = normalized(leftPage?.text);
        const rightText = normalized(rightPage?.text);
        if (!leftText || !rightText) continue;
        const combined = `${leftText} ${rightText}`;
        const idx = combined.indexOf(quote);
        if (idx >= 0 && idx < leftText.length && idx + quote.length > leftText.length) {
          reasons.add('cross-page');
          totalOccurrences += 1;
          const pageLabel = typeof leftPage.pageLabel === 'string' && leftPage.pageLabel.trim()
            ? leftPage.pageLabel.trim()
            : null;
          choices.push({
            pageNumber: leftPage.pageNumber,
            pageLabel,
            occurrenceIndex: 0,
            pageMatchCount: 1,
            context: combined.slice(Math.max(idx - 40, 0), idx + quote.length + 80),
          });
        }
      }
      if (totalOccurrences > 1) {
        reasons.add('repeated-text');
      }
    }
  }

  // Geometry comparison against matched candidate page(s) or fallback originalPage.
  /** @type {ReturnType<typeof comparePageGeometry>} */
  let geometryDiff = null;
  if (choices.length > 0) {
    /** @type {Set<number>} */
    const checkedPages = new Set();
    for (const choice of choices) {
      if (checkedPages.has(choice.pageNumber)) continue;
      checkedPages.add(choice.pageNumber);
      const page = pageByNumber.get(choice.pageNumber);
      const diff = comparePageGeometry(anchor, page);
      if (diff && !geometryDiff) geometryDiff = diff;
      if (diff?.mismatch) {
        geometryDiff = diff;
        reasons.add('geometry-mismatch');
        break;
      }
    }
  } else if (origPage !== null && pageByNumber.has(origPage)) {
    geometryDiff = comparePageGeometry(anchor, pageByNumber.get(origPage));
    if (geometryDiff?.mismatch) {
      reasons.add('geometry-mismatch');
    }
  }

  const pageLabel = choices.length > 0
    ? choices[0].pageLabel
    : (origPage !== null && pageByNumber.has(origPage)
      ? (typeof pageByNumber.get(origPage)?.pageLabel === 'string' && pageByNumber.get(origPage).pageLabel.trim()
        ? pageByNumber.get(origPage).pageLabel.trim()
        : null)
      : null);

  const exactBlocked = reasons.has('geometry-mismatch') || reasons.has('scan-no-text');
  const hasUnreliable = [...reasons].some((reason) => UNRELIABLE_REASONS.has(reason));

  /** @type {'exact' | 'unique' | 'candidate' | 'unresolved'} */
  const match = choices.length === 0
    ? 'unresolved'
    : exact
      ? (exactBlocked ? 'candidate' : 'exact')
      : (hasUnreliable || choices.length > 1 ? 'candidate' : 'unique');

  return {
    match,
    matchCount: totalOccurrences,
    pageLabel,
    geometryDiff,
    reasons: [...reasons],
    choices,
  };
}

/**
 * @param {any} db
 * @param {string} tableName
 * @returns {boolean}
 */
function hasTable(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

/**
 * Ensure `pdf_locator_mappings` exists with all P1 evidence columns.
 * @param {any} db
 */
function ensureLocatorMappingsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pdf_locator_mappings (
      id TEXT PRIMARY KEY, paper_id TEXT, attachment_id TEXT, note_id TEXT,
      anchor_id TEXT, content_hash TEXT, page_number INTEGER, exact INTEGER,
      action TEXT, created_at INTEGER,
      excerpt TEXT, candidate_context TEXT, page_label TEXT, match_type TEXT,
      geometry_json TEXT, original_attachment_id TEXT, original_page INTEGER,
      original_content_hash TEXT
    )
  `);
  const cols = new Set(db.prepare('PRAGMA table_info(pdf_locator_mappings)').all().map((/** @type {any} */ c) => c.name));
  for (const [name, definition] of LOCATOR_EVIDENCE_COLUMNS) {
    if (!cols.has(name)) {
      db.exec(`ALTER TABLE pdf_locator_mappings ADD COLUMN ${name} ${definition}`);
    }
  }
}

/**
 * Resolve original source attachment metadata, falling back to `pdf_attachment_history`
 * when the old attachment has been detached from `paper.attachments`.
 *
 * @param {any} db
 * @param {any} paper
 * @param {any} anchor
 */
function resolveOriginalSource(db, paper, anchor) {
  const anchorAttId = typeof anchor?.pdfLocation?.attachmentId === 'string' && anchor.pdfLocation.attachmentId.trim()
    ? anchor.pdfLocation.attachmentId.trim()
    : null;
  const anchorHash = normalizeHash(anchor?.pdfLocation?.contentHash);
  const attachments = Array.isArray(paper?.attachments) ? paper.attachments : [];

  if (anchorAttId) {
    const active = attachments.find((/** @type {any} */ item) => item.id === anchorAttId);
    if (active) {
      return {
        originalAttachmentId: active.id,
        originalName: active.fileName ?? null,
        originalContentHash: normalizeHash(active.contentHash) ?? anchorHash,
        originalKind: active.kind ?? null,
        sourceDetached: false,
      };
    }
    if (hasTable(db, 'pdf_attachment_history')) {
      const hist = db.prepare(`
        SELECT attachment_id, kind, file_name, content_hash
        FROM pdf_attachment_history
        WHERE paper_id = ? AND attachment_id = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `).get(paper.id, anchorAttId);
      if (hist) {
        return {
          originalAttachmentId: String(hist.attachment_id),
          originalName: typeof hist.file_name === 'string' && hist.file_name.trim() ? hist.file_name : null,
          originalContentHash: normalizeHash(hist.content_hash) ?? anchorHash,
          originalKind: typeof hist.kind === 'string' ? hist.kind : null,
          sourceDetached: true,
        };
      }
    }
    return {
      originalAttachmentId: anchorAttId,
      originalName: null,
      originalContentHash: anchorHash,
      originalKind: null,
      sourceDetached: true,
    };
  }

  if (anchorHash) {
    const activeByHash = attachments.find((/** @type {any} */ item) => normalizeHash(item.contentHash) === anchorHash);
    if (activeByHash) {
      return {
        originalAttachmentId: activeByHash.id,
        originalName: activeByHash.fileName ?? null,
        originalContentHash: anchorHash,
        originalKind: activeByHash.kind ?? null,
        sourceDetached: false,
      };
    }
    if (hasTable(db, 'pdf_attachment_history')) {
      const hist = db.prepare(`
        SELECT attachment_id, kind, file_name, content_hash
        FROM pdf_attachment_history
        WHERE paper_id = ? AND lower(content_hash) = ?
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `).get(paper.id, anchorHash);
      if (hist) {
        return {
          originalAttachmentId: String(hist.attachment_id),
          originalName: typeof hist.file_name === 'string' && hist.file_name.trim() ? hist.file_name : null,
          originalContentHash: normalizeHash(hist.content_hash) ?? anchorHash,
          originalKind: typeof hist.kind === 'string' ? hist.kind : null,
          sourceDetached: true,
        };
      }
    }
    return {
      originalAttachmentId: null,
      originalName: null,
      originalContentHash: anchorHash,
      originalKind: null,
      sourceDetached: true,
    };
  }

  if (hasTable(db, 'pdf_attachment_history')) {
    const hist = db.prepare(`
      SELECT attachment_id, kind, file_name, content_hash
      FROM pdf_attachment_history
      WHERE paper_id = ? AND kind = 'pdf'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(paper.id);
    if (hist) {
      const active = attachments.find((/** @type {any} */ item) => item.id === hist.attachment_id);
      if (active) {
        return {
          originalAttachmentId: active.id,
          originalName: active.fileName ?? null,
          originalContentHash: normalizeHash(active.contentHash) ?? normalizeHash(hist.content_hash),
          originalKind: active.kind ?? null,
          sourceDetached: false,
        };
      }
      return {
        originalAttachmentId: String(hist.attachment_id),
        originalName: typeof hist.file_name === 'string' && hist.file_name.trim() ? hist.file_name : null,
        originalContentHash: normalizeHash(hist.content_hash),
        originalKind: typeof hist.kind === 'string' ? hist.kind : null,
        sourceDetached: true,
      };
    }
  }

  return {
    originalAttachmentId: null,
    originalName: null,
    originalContentHash: null,
    originalKind: null,
    sourceDetached: false,
  };
}

/**
 * @param {string | undefined} file
 * @param {string} paperId
 */
function readAnchors(file, paperId) {
  if (!file || !fs.existsSync(file)) return [];
  const db = openSqliteWithTimeout(file, { readOnly: true });
  try {
    const rows = db.prepare('SELECT id,paper_id,anchors FROM notes WHERE deleted_at IS NULL AND anchors IS NOT NULL').all();
    return rows.flatMap((/** @type {any} */ row) => {
      let anchors;
      try { anchors = JSON.parse(String(row.anchors)); } catch { return []; }
      if (!Array.isArray(anchors)) return [];
      return anchors
        .filter((/** @type {any} */ anchor) => anchor?.id && String(anchor.paperId || row.paper_id).replace(/^native-library:/, '') === paperId)
        .map((/** @type {any} */ anchor) => ({ noteId: row.id, anchor }));
    });
  } finally {
    db.close();
  }
}

/**
 * @param {any} context
 */
function createPdfLocatorCommands(context) {
  const anchorsFor = context.readAnchors ?? ((/** @type {string} */ paperId) => readAnchors(context.appPaths?.notesDatabasePath, paperId));
  const readPages = context.readPages ?? (async (/** @type {any} */ attachment) => {
    const file = attachment.storedPath;
    if (!context.pathPolicy?.isReadAllowed(file)) throw new Error('PATH_NOT_AUTHORIZED');
    const contentHash = normalizeHash(await hashFile(file));
    const pdf = createPdfMetadataCommands(context);
    const result = await pdf.pdf_extract_text_pages({ path: file, includeGeometry: true });
    if (normalizeHash(await hashFile(file)) !== contentHash) throw new Error('FILE_CHANGED');
    return { ...result, contentHash };
  });

  /**
   * @param {any} db
   * @param {{ paperId: string; noteId: string; anchorId: string }} request
   */
  function latest(db, request) {
    if (!hasTable(db, 'pdf_locator_mappings')) return null;
    return db.prepare('SELECT * FROM pdf_locator_mappings WHERE paper_id=? AND note_id=? AND anchor_id=? ORDER BY rowid DESC LIMIT 1')
      .get(request.paperId, request.noteId, request.anchorId);
  }

  /**
   * @param {{ paperId: string; attachmentId: string }} request
   */
  async function load(request) {
    const paper = context.store.getPaper(request.paperId);
    const attachment = paper?.attachments.find((/** @type {any} */ item) => item.id === request.attachmentId && !item.missing);
    if (!attachment) throw new Error('ATTACHMENT_NOT_FOUND');
    const rawDocument = await readPages(attachment);
    const documentHash = normalizeHash(rawDocument.contentHash);
    const attachmentHash = normalizeHash(attachment.contentHash);
    if (attachmentHash && documentHash && attachmentHash !== documentHash) {
      throw new Error('FILE_CHANGED');
    }
    if (context.store.getPaper(paper.id)?.updatedAt !== paper.updatedAt) throw new Error('PAPER_CONFLICT');
    const document = { ...rawDocument, contentHash: documentHash ?? rawDocument.contentHash };
    return { paper, attachment, document };
  }

  /**
   * @param {{ paper: any; attachment: any; document: any }} data
   * @param {{ noteId: string; anchor: any }} entry
   */
  function describe(data, entry) {
    const { paper, attachment, document } = data;
    const { noteId, anchor } = entry;
    const db = context.store.getDatabase();
    const source = resolveOriginalSource(db, paper, anchor);
    const docHash = normalizeHash(document.contentHash);
    const exact = Boolean(source.originalContentHash && docHash && source.originalContentHash === docHash);
    const current = latest(db, { paperId: paper.id, noteId, anchorId: anchor.id });
    const token = createHash('sha256').update(JSON.stringify([
      paper.id,
      paper.updatedAt,
      attachment.id,
      document.contentHash,
      noteId,
      anchor,
      current?.id ?? null,
    ])).digest('hex');
    const active = current?.attachment_id === attachment.id
      && normalizeHash(current?.content_hash) === docHash;
    const matched = matchLocator(anchor, document.pages, exact, {
      sourceDetached: source.sourceDetached,
      sourceKind: source.originalKind,
      targetKind: attachment.kind ?? null,
      targetVariant: attachment.variant ?? null,
    });
    const mappedPage = active && current.action === 'accept' ? current.page_number : null;
    const mappedPageObj = mappedPage !== null && Array.isArray(document.pages)
      ? document.pages.find((/** @type {any} */ page) => page.pageNumber === mappedPage)
      : null;
    const mappedPageLabel = mappedPage !== null
      ? (current?.page_label ?? mappedPageObj?.pageLabel ?? null)
      : null;

    return {
      noteId,
      anchorId: anchor.id,
      excerpt: anchor.excerpt || anchor.label || '',
      originalAttachmentId: source.originalAttachmentId,
      originalPage: originalPage(anchor),
      originalName: source.originalName,
      originalContentHash: source.originalContentHash,
      ...matched,
      pageCount: Number.isSafeInteger(document.pageCount) ? document.pageCount : (Array.isArray(document.pages) ? document.pages.length : 0),
      token,
      mappedPage,
      mappedPageLabel,
      skipped: Boolean(active && current.action === 'skip'),
    };
  }

  return {
    /** @param {{ paperId: string }} input */
    async library_attachment_tool_summary({ paperId }) {
      const paper = context.store.getPaper(paperId);
      if (!paper) throw new Error('PAPER_NOT_FOUND');
      const db = context.store.getDatabase();
      const detachedCount = db.prepare(`
        SELECT COUNT(*) AS count FROM pdf_attachment_history h
        WHERE h.paper_id=? AND NOT EXISTS (
          SELECT 1 FROM attachments a WHERE a.paper_id=h.paper_id AND a.id=h.attachment_id
        )`).get(paperId).count;
      let pendingReviewCount = 0;
      if (paper.sourceRevision || detachedCount) {
        const primary = paper.attachments.find((/** @type {any} */ item) => item.id === paper.primaryAttachmentId);
        for (const { noteId, anchor } of await anchorsFor(paperId)) {
          const source = resolveOriginalSource(db, paper, anchor);
          const anchorHash = normalizeHash(anchor.pdfLocation?.contentHash) ?? source.originalContentHash;
          const currentHash = normalizeHash(primary?.contentHash);
          const replaced = primary && source.originalAttachmentId === primary.id && anchorHash && currentHash && anchorHash !== currentHash;
          if (!replaced && !source.sourceDetached && source.originalKind !== 'version-pdf') continue;
          if (currentHash && currentHash === anchorHash) continue;
          const mapping = latest(db, { paperId, noteId, anchorId: anchor.id });
          if (mapping?.action === 'accept' && primary && mapping.attachment_id === primary.id &&
            normalizeHash(mapping.content_hash) === normalizeHash(primary.contentHash)) continue;
          pendingReviewCount++;
        }
      }
      return { detachedCount, pendingReviewCount };
    },
    /** @param {{ request: { paperId: string; attachmentId: string } }} args */
    async library_preview_pdf_locators({ request }) {
      const data = await load(request);
      return anchorsFor(request.paperId).map((/** @type {any} */ entry) => describe(data, entry));
    },
    /** @param {{ request: { paperId: string; attachmentId: string; noteId: string; anchorId: string; action: 'accept' | 'skip' | 'undo'; pageNumber?: number; token: string } }} args */
    async library_save_pdf_locator({ request }) {
      const data = await load(request);
      const { paperId, attachmentId, noteId, anchorId, action, pageNumber } = request;
      const entry = anchorsFor(paperId).find((/** @type {any} */ item) => item.noteId === noteId && item.anchor.id === anchorId);
      if (!entry) throw new Error('ANCHOR_NOT_FOUND');
      if (action === 'accept' && (!Number.isSafeInteger(pageNumber) || /** @type {number} */ (pageNumber) < 1 || /** @type {number} */ (pageNumber) > data.document.pageCount)) {
        throw new Error('PAGE_OUT_OF_RANGE');
      }
      const db = context.store.getDatabase();
      return withTransaction(db, () => {
        ensureLocatorMappingsTable(db);
        const row = describe(data, entry);
        if (row.token !== request.token || context.store.getPaper(paperId)?.updatedAt !== data.paper.updatedAt) {
          throw new Error('LOCATOR_CONFLICT');
        }
        if (action === 'undo' && !row.skipped && !row.mappedPage) throw new Error('LOCATOR_CONFLICT');

        const chosenPage = action === 'accept' && Number.isSafeInteger(pageNumber)
          ? (Array.isArray(data.document.pages)
            ? data.document.pages.find((/** @type {any} */ page) => page.pageNumber === pageNumber) ?? null
            : null)
          : null;
        const chosenChoice = action === 'accept'
          ? row.choices.find((choice) => choice.pageNumber === pageNumber) ?? null
          : row.choices[0] ?? null;
        const candidateContext = chosenChoice?.context
          ?? (chosenPage ? normalized(chosenPage.text).slice(0, 220) : null)
          ?? null;
        const savedPageLabel = action === 'accept'
          ? (chosenPage?.pageLabel ?? chosenChoice?.pageLabel ?? null)
          : (row.pageLabel ?? null);
        const targetGeometry = chosenPage && pageHasGeometry(chosenPage)
          ? {
            width: chosenPage.width ?? null,
            height: chosenPage.height ?? null,
            rotation: chosenPage.rotation ?? 0,
            mediaBox: chosenPage.mediaBox ?? null,
            cropBox: chosenPage.cropBox ?? null,
            pageLabel: chosenPage.pageLabel ?? null,
          }
          : null;
        const geometryJson = JSON.stringify({
          geometryDiff: row.geometryDiff,
          reasons: row.reasons,
          matchCount: row.matchCount,
          targetGeometry,
        });

        db.prepare(`
          INSERT INTO pdf_locator_mappings (
            id, paper_id, attachment_id, note_id, anchor_id, content_hash,
            page_number, exact, action, created_at,
            excerpt, candidate_context, page_label, match_type,
            geometry_json, original_attachment_id, original_page, original_content_hash
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          randomUUID(),
          paperId,
          attachmentId,
          noteId,
          anchorId,
          data.document.contentHash,
          action === 'accept' ? pageNumber : null,
          Number(row.match === 'exact' && pageNumber === row.originalPage),
          action,
          Date.now(),
          row.excerpt || null,
          candidateContext,
          savedPageLabel,
          row.match,
          geometryJson,
          row.originalAttachmentId ?? null,
          row.originalPage ?? null,
          row.originalContentHash ?? null,
        );
        return describe(data, entry);
      });
    },
    /** @param {{ request: { paperId: string; noteId: string; anchorId: string } }} args */
    library_resolve_pdf_locator({ request }) {
      const row = latest(context.store.getDatabase(), request);
      if (row?.action !== 'accept') return null;
      const attachment = context.store.getPaper(request.paperId)?.attachments.find((/** @type {any} */ item) => item.id === row.attachment_id);
      if (!attachment || attachment.missing || normalizeHash(attachment.contentHash) !== normalizeHash(row.content_hash)) {
        return null;
      }
      return {
        pageNumber: row.page_number,
        attachmentId: row.attachment_id,
        contentHash: row.content_hash,
        exact: !!row.exact,
        pageLabel: row.page_label ?? null,
        matchType: row.match_type ?? null,
      };
    },
  };
}

module.exports = {
  comparePageGeometry,
  createPdfLocatorCommands,
  matchLocator,
  originalPage,
  resolveOriginalSource,
};
