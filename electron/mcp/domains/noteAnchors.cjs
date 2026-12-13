'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { buildAnchorsFromQaCitations } = require('../../../src/shared/noteAnchorBlocks.cjs');
const { findMineruBlockForPaper } = require('./mineru.cjs');
const { cleanString } = require('./shared.cjs');

const MAX_CREATE_NOTE_ANCHORS = 50;

/**
 * Validate and materialize explicit MCP `anchors[]` entries.
 * - Rejects unknown `paperId` with `PAPER_NOT_FOUND`.
 * - If `blockId` is given, verifies it against MinerU cache / `rag_chunks`, rejecting hallucinated IDs with `INVALID_ANCHOR_BLOCK`.
 * - Without `blockId`, requires `pageNumber >= 1` (or `pageIndex >= 0`) and non-empty `excerpt` (`source: 'pdf'`).
 * @param {any} service
 * @param {Array<Record<string, any>>} rawAnchors
 * @param {string} defaultPaperId
 * @param {Map<string, Record<string, any>>} paperById
 * @param {number} createdAt
 */
function buildValidatedNoteAnchors(service, rawAnchors, defaultPaperId, paperById, createdAt) {
  if (!Array.isArray(rawAnchors)) {
    throw new Error('anchors must be an array');
  }
  if (rawAnchors.length > MAX_CREATE_NOTE_ANCHORS) {
    throw new Error(`create_note accepts at most ${MAX_CREATE_NOTE_ANCHORS} anchors per call`);
  }

  /** @type {Array<{ id: string; [key: string]: any }>} */
  const built = [];
  const usedIds = new Set();

  for (let index = 0; index < rawAnchors.length; index += 1) {
    const item = rawAnchors[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`anchors[${index}] must be an object`);
    }
    const rawAnchorPaperId = cleanString(item.paperId) || (defaultPaperId && defaultPaperId !== 'global-notes' ? defaultPaperId : '');
    const anchorPaperId = rawAnchorPaperId ? canonicalPaperId(rawAnchorPaperId) : '';
    if (!anchorPaperId || !service.paperExists(anchorPaperId)) {
      throw Object.assign(
        new Error(`PAPER_NOT_FOUND: Anchor paper does not exist: ${rawAnchorPaperId || '(missing paperId)'}`),
        { code: 'PAPER_NOT_FOUND', details: { anchorIndex: index, paperId: rawAnchorPaperId || null } },
      );
    }

    const paperStub = paperById.get(anchorPaperId);
    const paperTitle = cleanString(paperStub?.title) || anchorPaperId;
    const rawBlockId = cleanString(item.blockId);

    const parsedPageIndex = item.pageIndex !== undefined && item.pageIndex !== null
      ? Number(item.pageIndex)
      : NaN;
    const parsedPageNumber = item.pageNumber !== undefined && item.pageNumber !== null
      ? Number(item.pageNumber)
      : NaN;
    const inputPageIndex = Number.isInteger(parsedPageIndex) && parsedPageIndex >= 0
      ? parsedPageIndex
      : (Number.isInteger(parsedPageNumber) && parsedPageNumber >= 1 ? parsedPageNumber - 1 : null);

    /** @type {'blocks' | 'pdf'} */
    let source = 'pdf';
    /** @type {number | null} */
    let pageIndex = inputPageIndex;
    /** @type {string | null} */
    let blockId = null;
    let excerpt = cleanString(item.excerpt);

    if (rawBlockId) {
      const verified = findMineruBlockForPaper(service, anchorPaperId, rawBlockId, paperTitle);
      if (!verified.found) {
        throw Object.assign(
          new Error(`INVALID_ANCHOR_BLOCK: Block "${rawBlockId}" was not found in paper ${anchorPaperId}.`),
          {
            code: 'INVALID_ANCHOR_BLOCK',
            details: { anchorIndex: index, paperId: anchorPaperId, blockId: rawBlockId },
          },
        );
      }
      source = verified.source === 'pdf' ? 'pdf' : 'blocks';
      blockId = rawBlockId;
      if (verified.pageIndex !== null && verified.pageIndex !== undefined) {
        pageIndex = verified.pageIndex;
      }
      if (!excerpt && verified.excerpt) {
        excerpt = verified.excerpt;
      }
    } else {
      if (pageIndex === null) {
        throw new Error(`anchors[${index}]: non-MinerU anchor without blockId requires pageNumber >= 1 or pageIndex >= 0`);
      }
      if (!excerpt) {
        throw new Error(`anchors[${index}]: non-MinerU anchor without blockId requires a non-empty excerpt`);
      }
      source = 'pdf';
    }

    let anchorId = cleanString(item.id) || `anchor-${createdAt}-${index}`;
    if (usedIds.has(anchorId)) {
      anchorId = `${anchorId}-${index}`;
    }
    usedIds.add(anchorId);

    const label = cleanString(item.label) || (pageIndex !== null ? `P${pageIndex + 1}` : '定位');
    built.push({
      id: anchorId,
      paperId: anchorPaperId,
      label,
      sourceTitle: paperTitle,
      excerpt,
      source,
      pageIndex,
      blockId,
      ...(source === 'pdf' && pageIndex !== null ? { pdfLocation: { pageNumber: pageIndex + 1 } } : {}),
      createdAt,
    });
  }

  return built;
}

/**
 * Extract located anchors from selected messages of a saved QA session.
 * @param {any} session
 * @param {Array<Record<string, any>>} selectedMessages
 * @param {Map<string, Record<string, any>>} paperById
 * @param {number} createdAt
 */
function extractAnchorsFromQaSession(session, selectedMessages, paperById, createdAt) {
  /** @type {Array<{ id: string; [key: string]: any }>} */
  const anchors = [];
  const dedupe = new Set();
  const sessionPaperId = session.paperId ? canonicalPaperId(session.paperId) : '';
  const sessionPaperTitle = cleanString(paperById.get(sessionPaperId)?.title) || session.title || '';

  for (const message of selectedMessages) {
    const citations = Array.isArray(message.citations) ? message.citations : [];
    if (citations.length === 0) continue;
    const built = buildAnchorsFromQaCitations(citations, {
      paperId: sessionPaperId,
      paperTitle: sessionPaperTitle,
      messageId: message.id,
      createdAt,
    });
    for (const anchor of built.anchors) {
      const normalizedPaperId = anchor.paperId ? canonicalPaperId(anchor.paperId) : '';
      const resolvedPaperTitle = cleanString(anchor.sourceTitle)
        || cleanString(paperById.get(normalizedPaperId)?.title)
        || sessionPaperTitle;
      const dedupeKey = `${normalizedPaperId}|${anchor.blockId || ''}|${anchor.pageIndex ?? ''}|${anchor.excerpt}`;
      if (dedupe.has(dedupeKey)) continue;
      dedupe.add(dedupeKey);
      anchors.push({
        ...anchor,
        id: String(anchor.id),
        paperId: normalizedPaperId || undefined,
        sourceTitle: resolvedPaperTitle || undefined,
      });
      if (anchors.length >= MAX_CREATE_NOTE_ANCHORS) {
        return anchors;
      }
    }
  }

  return anchors;
}

module.exports = {
  MAX_CREATE_NOTE_ANCHORS,
  buildValidatedNoteAnchors,
  extractAnchorsFromQaSession,
};
