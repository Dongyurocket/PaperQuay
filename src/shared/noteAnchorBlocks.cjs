'use strict';

/**
 * Shared Tiptap `noteAnchorBlock` builder and QA citation-to-anchor mapper.
 * Used by both the desktop renderer (`noteUtils.ts`, `readerQaNote.ts`) and
 * the MCP notes domain (`electron/mcp/domains/notes.cjs`) so anchor structures
 * never drift between desktop and Agent writes.
 */

/** @param {unknown} value */
function cleanText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Normalize anchor page labels such as `P 3`, `P3-P5`, `P3 · 2 块` into canonical form.
 * @param {string} value
 * @returns {string}
 */
function normalizeAnchorPageLabel(value) {
  const normalized = String(value || '').replace(/\s+/g, ' ').trim();
  const pageMatch = normalized.match(/\bP\s*(\d+)\b(?:\s*[–-]\s*P?\s*(\d+)\b)?(?:\s*·\s*(\d+)\s*(块|blocks?))?/i);

  if (pageMatch) {
    const unit = pageMatch[4] ? (/^b/i.test(pageMatch[4]) ? ' blocks' : '块') : '';
    return `P${pageMatch[1]}${pageMatch[2] ? `–P${pageMatch[2]}` : ''}${pageMatch[3] ? ` · ${pageMatch[3]}${unit}` : ''}`;
  }
  return normalized || '定位';
}

/**
 * Build a Tiptap `noteAnchorBlock` node JSON from a `NoteAnchor` record.
 * @param {Record<string, any>} anchor
 * @returns {{ type: 'noteAnchorBlock'; attrs: Record<string, any> }}
 */
function noteAnchorBlockFromAnchor(anchor) {
  const rawLabel = typeof anchor?.label === 'string' ? anchor.label : '';
  const label =
    /\bP\s*\d+(?:\s*[–-]\s*P?\s*\d+|\s*·\s*\d+\s*(?:块|blocks?))/iu.test(rawLabel)
      ? normalizeAnchorPageLabel(rawLabel)
      : anchor?.pdfLocation?.pageNumber
        ? `P${anchor.pdfLocation.pageNumber}`
        : typeof anchor?.pageIndex === 'number'
          ? `P${anchor.pageIndex + 1}`
          : '定位';
  const sourceTitle = String(anchor?.sourceTitle || '').replace(/\s+/g, ' ').trim() || '文献';

  return {
    type: 'noteAnchorBlock',
    attrs: {
      anchorId: anchor.id,
      label,
      sourceLabel: anchor.source === 'blocks' ? '正文摘录' : '摘录',
      sourceTitle,
      excerpt: typeof anchor.excerpt === 'string' ? anchor.excerpt : '',
      aiEnhanced: anchor.aiEnhanced === true,
      ...(Array.isArray(anchor.blockIds) ? { blockIds: [...anchor.blockIds] } : {}),
      ...(anchor.pageEndIndex !== undefined ? { pageEndIndex: anchor.pageEndIndex } : {}),
    },
  };
}

/**
 * Convert QA assistant message citations into `NoteAnchor` records and citation-label lookup.
 * @param {Array<Record<string, any>>} citations
 * @param {{ paperId: string; paperTitle: string; messageId: string; createdAt: number }} context
 */
function buildAnchorsFromQaCitations(citations, context) {
  /** @type {Array<Record<string, any>>} */
  const anchors = [];
  /** @type {Map<string, { id: string; label: string }>} */
  const anchorByCitationLabel = new Map();
  /** @type {string[]} */
  const unlocated = [];

  const list = Array.isArray(citations) ? citations : [];
  for (let index = 0; index < list.length; index += 1) {
    const citation = list[index];
    if (!citation || typeof citation !== 'object') continue;
    const hasPageIndex =
      citation.pageIndex !== null
      && citation.pageIndex !== undefined
      && citation.pageIndex !== ''
      && typeof citation.pageIndex !== 'boolean';
    const rawPageIndex = hasPageIndex ? Number(citation.pageIndex) : NaN;
    const hasPageNumber =
      citation.pageNumber !== null
      && citation.pageNumber !== undefined
      && citation.pageNumber !== ''
      && typeof citation.pageNumber !== 'boolean';
    const rawPageNumber = hasPageNumber ? Number(citation.pageNumber) : NaN;
    const pageIndex = Number.isInteger(rawPageIndex) && rawPageIndex >= 0
      ? rawPageIndex
      : (Number.isInteger(rawPageNumber) && rawPageNumber >= 1
        ? rawPageNumber - 1
        : null);
    const blockId = cleanText(citation.blockId) || null;
    if (pageIndex === null && !blockId) {
      const preview = cleanText(citation.previewText) || cleanText(citation.excerpt);
      unlocated.push(`${cleanText(citation.label)}: ${preview}`.trim());
      continue;
    }
    const attachmentId = cleanText(citation.attachmentId) || undefined;
    const contentHash = cleanText(citation.contentHash) || undefined;
    const hasSourceRevision =
      citation.sourceRevision !== null
      && citation.sourceRevision !== undefined
      && citation.sourceRevision !== ''
      && typeof citation.sourceRevision !== 'boolean';
    const rawSourceRevision = hasSourceRevision ? Number(citation.sourceRevision) : NaN;
    const sourceRevision = Number.isInteger(rawSourceRevision) && rawSourceRevision >= 0
      ? rawSourceRevision
      : undefined;
    const attachmentMeta = attachmentId
      ? {
          attachmentId,
          ...(contentHash ? { contentHash } : {}),
          ...(sourceRevision !== undefined ? { sourceRevision } : {}),
        }
      : (contentHash ? { contentHash } : {});
    const anchor = {
      id: `qa:${context.messageId}:${index}`,
      paperId: cleanText(citation.paperId) || context.paperId,
      label: pageIndex === null ? (cleanText(citation.label) || '定位') : `P${pageIndex + 1}`,
      sourceTitle: cleanText(citation.paperTitle) || context.paperTitle,
      excerpt: typeof citation.previewText === 'string'
        ? citation.previewText
        : (typeof citation.excerpt === 'string' ? citation.excerpt : ''),
      source: citation.sourceType === 'pdf-text' || (!blockId && pageIndex !== null) ? 'pdf' : 'blocks',
      pageIndex,
      blockId,
      ...attachmentMeta,
      ...(pageIndex !== null && (!blockId || attachmentId)
        ? { pdfLocation: { pageNumber: pageIndex + 1, ...attachmentMeta } }
        : {}),
      createdAt: context.createdAt,
    };
    anchors.push(anchor);
    const rawLabel = cleanText(citation.label).replace(/^\[|\]$/g, '').trim();
    const noteMatch = rawLabel.match(/^[nN](\d+)$/);
    const annMatch = rawLabel.match(/^(?:ann|ANN)(\d+)$/);
    const normalizedLabel = noteMatch
      ? `N${noteMatch[1]}`
      : annMatch
        ? `ANN${annMatch[1]}`
        : rawLabel.replace(/^[sS]/, '');
    if (normalizedLabel) {
      anchorByCitationLabel.set(normalizedLabel, { id: anchor.id, label: anchor.label });
    }
  }

  return { anchors, anchorByCitationLabel, unlocated };
}

/**
 * Append `noteAnchorBlock` nodes to a Tiptap document for any anchors not yet rendered as blocks.
 * @param {Record<string, any>} documentJson
 * @param {Array<Record<string, any>>} anchors
 */
function appendNoteAnchorBlocks(documentJson, anchors) {
  const anchorList = Array.isArray(anchors) ? anchors : [];
  if (anchorList.length === 0) return documentJson;

  const existingBlockAnchorIds = new Set();
  const baseContent = Array.isArray(documentJson?.content) ? [...documentJson.content] : [];
  for (const node of baseContent) {
    if (node?.type === 'noteAnchorBlock' && typeof node?.attrs?.anchorId === 'string') {
      existingBlockAnchorIds.add(node.attrs.anchorId);
    }
  }

  const missingBlocks = anchorList
    .filter((anchor) => anchor?.id && !existingBlockAnchorIds.has(anchor.id))
    .map((anchor) => noteAnchorBlockFromAnchor(anchor));

  if (missingBlocks.length === 0) return documentJson;

  return {
    ...(documentJson && typeof documentJson === 'object' ? documentJson : { type: 'doc' }),
    type: 'doc',
    content: [...baseContent, ...missingBlocks],
  };
}

module.exports = {
  appendNoteAnchorBlocks,
  buildAnchorsFromQaCitations,
  normalizeAnchorPageLabel,
  noteAnchorBlockFromAnchor,
};
