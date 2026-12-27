const { stripRagQueryTemplateNoise } = require('../../src/shared/ragQueryUtils.cjs');
const { canonicalPaperId } = require('../../src/shared/paperIdentity.cjs');

// Keep non-library identities intact (standalone:/zotero-local: are not aliases).
function canonicalDocumentKey(value) {
  return canonicalPaperId(value);
}

// stripRagQueryTemplateNoise also applies the shared C7 cleanText normalization.
function cleanQuery(value) {
  return stripRagQueryTemplateNoise(typeof value === 'string' ? value : '').combined;
}

function estimateTokens(text) {
  const value = typeof text === 'string' ? text : '';
  const wide = (value.match(/[㐀-鿿豈-﫿぀-ヿ가-힯]/g) ?? []).length;
  return Math.ceil(wide + (value.length - wide) / 3);
}

function trimToTokens(text, budget) {
  const value = typeof text === 'string' ? text : '';
  if (estimateTokens(value) <= budget) return value;
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (estimateTokens(value.slice(0, middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return value.slice(0, low);
}

const DEFAULT_CONTEXT_WINDOW_FALLBACK = 64_000;
const SHORT_DOC_MAX_EVIDENCE_TOKENS = 16_000;
const LONG_DOC_MAX_EVIDENCE_TOKENS = 32_000;
const LONG_DOC_MIN_CONTEXT_WINDOW = 64_000;

/**
 * Resolve effective context window and evidence token ceiling.
 * - Unconfigured `contextWindow` falls back safely to 64,000 so trimming is never disabled.
 * - Long documents with effective `contextWindow >= 64,000` scale up to a strict 32,000-token
 *   ceiling (against Context Rot), while normal short papers stay capped at 16,000.
 * @param {Record<string, any>} [options]
 */
function resolveEvidenceBudget(options = {}) {
  const finite = (value, fallback = 0) => (Number.isFinite(value) ? Math.max(0, value) : fallback);
  const hasExplicitContextWindow = Number.isFinite(options.contextWindow) && options.contextWindow > 0;
  const effectiveContextWindow = hasExplicitContextWindow
    ? Math.trunc(options.contextWindow)
    : DEFAULT_CONTEXT_WINDOW_FALLBACK;
  const pageCount = Number.isFinite(Number(options.pageCount)) && Number(options.pageCount) > 0
    ? Math.trunc(Number(options.pageCount))
    : null;
  const isLongDocument = options.isLongDocument === true || (pageCount !== null && pageCount >= 50);
  const useLongDocCeiling = isLongDocument && effectiveContextWindow >= LONG_DOC_MIN_CONTEXT_WINDOW;
  const ceiling = useLongDocCeiling ? LONG_DOC_MAX_EVIDENCE_TOKENS : SHORT_DOC_MAX_EVIDENCE_TOKENS;
  const remainingContextTokens = Number.isFinite(options.remainingContextTokens)
    ? Math.max(0, options.remainingContextTokens)
    : Math.max(0, effectiveContextWindow - finite(options.usedContextTokens) - finite(options.reservedOutputTokens));
  const windowBudget = Math.min(ceiling, Math.floor(remainingContextTokens * 0.6));
  const maxEvidenceTokens = Number.isFinite(options.maxEvidenceTokens)
    ? Math.min(LONG_DOC_MAX_EVIDENCE_TOKENS, Math.floor(Math.max(0, options.maxEvidenceTokens)))
    : windowBudget;
  return {
    maxEvidenceTokens,
    effectiveContextWindow,
    remainingContextTokens,
    isLongDocument,
    ceiling,
    usedFallbackContextWindow: !hasExplicitContextWindow,
  };
}

/**
 * One instance per QA turn. Seed IDs are reassigned in input order; only
 * anchored document chunks can consume IDs or evidence budget.
 */
function createEvidenceRegistry(options = {}) {
  const resolvedBudget = resolveEvidenceBudget(options);
  const { maxEvidenceTokens, effectiveContextWindow, isLongDocument } = resolvedBudget;
  const byKey = new Map();
  const byId = new Map();
  const noteByKey = new Map();
  const noteById = new Map();
  const papers = new Map();
  const paperHandles = new Map();
  let usedEvidenceTokens = 0;
  let noteCounter = 0;
  let annotationCounter = 0;

  function registerPaper(paper) {
    if (typeof paper === 'string') paper = { paperId: paper, documentKey: paper };
    const documentKey = paper?.documentKey || paper?.paperId || paper?.id;
    const canonical = canonicalDocumentKey(documentKey);
    if (!canonical) return null;
    const previous = papers.get(canonical);
    const paperRef = previous?.paperRef ?? `P${papers.size + 1}`;
    const entry = {
      ...previous, ...paper,
      paperId: canonicalDocumentKey(paper.paperId || paper.id || previous?.paperId || canonical),
      documentKey: previous?.documentKey || documentKey,
      paperRef,
    };
    papers.set(canonical, entry);
    paperHandles.set(paperRef, canonical);
    return { ...entry };
  }

  function resolvePaperRef(paperRef) {
    const key = paperHandles.get(paperRef) ?? canonicalDocumentKey(paperRef);
    const paper = papers.get(key);
    return paper ? { ...paper } : null;
  }

  function registerEvidence(evidence) {
    const documentKey = evidence?.documentKey;
    const sourceType = evidence?.sourceType;
    const chunkId = evidence?.chunkId;
    if (!canonicalDocumentKey(documentKey) || !['mineru-markdown', 'pdf-text'].includes(sourceType)
      || typeof chunkId !== 'string' || !chunkId.trim()) {
      return { error: 'INVALID_EVIDENCE', message: '证据必须定位到文献分块。' };
    }
    const key = `${canonicalDocumentKey(documentKey)}::${sourceType}::${chunkId}`;
    const previous = byKey.get(key);
    if (previous) return { citationId: `S${previous.label}`, alreadySeen: true, citation: { ...previous } };
    const text = evidence.text ?? evidence.previewText ?? '';
    const tokens = estimateTokens(text);
    if (usedEvidenceTokens + tokens > maxEvidenceTokens) {
      return { error: 'EVIDENCE_BUDGET_EXCEEDED', message: '证据预算已用尽，请基于已有证据作答。' };
    }
    const paper = resolvePaperRef(documentKey) ?? registerPaper({
      documentKey, paperId: evidence.paperId || canonicalDocumentKey(documentKey), title: evidence.paperTitle,
    });
    const number = byId.size + 1;
    const citationId = `S${number}`;
    const citation = {
      id: `cite:${number}`, label: String(number), documentKey, sourceType, chunkId,
      pageIndex: Number.isInteger(evidence.pageIndex) && evidence.pageIndex >= 0 ? evidence.pageIndex : null,
      blockId: evidence.blockId ?? null,
      previewText: trimToTokens(text, 200),
      ...(evidence.paperId || paper?.paperId ? { paperId: canonicalDocumentKey(evidence.paperId || paper.paperId) } : {}),
      ...(evidence.paperTitle || paper?.title ? { paperTitle: evidence.paperTitle || paper.title } : {}),
      ...(evidence.evidenceKind ? { evidenceKind: evidence.evidenceKind } : {}),
      ...(Number.isFinite(evidence.score ?? evidence.distance) ? { score: evidence.score ?? evidence.distance } : {}),
    };
    usedEvidenceTokens += tokens;
    byKey.set(key, citation);
    byId.set(citationId, citation);
    return { citationId, alreadySeen: false, citation: { ...citation } };
  }

  function registerNoteEvidence(item) {
    const noteId = typeof item?.noteId === 'string'
      ? item.noteId.trim()
      : typeof item?.id === 'string'
        ? item.id.trim()
        : '';
    if (!noteId) {
      return { error: 'INVALID_NOTE_EVIDENCE', message: '笔记或批注必须具备有效 ID。' };
    }
    const isAnnotation = item?.kind === 'annotation' || item?.type === 'highlight' || item?.type === 'area';
    const key = `${isAnnotation ? 'annotation' : 'note'}::${noteId}`;
    const previous = noteByKey.get(key);
    if (previous) {
      return { citationId: previous.citationId, alreadySeen: true, citation: { ...previous } };
    }
    const text = item.text ?? item.comment ?? item.excerpt ?? item.previewText ?? '';
    const tokens = estimateTokens(text);
    if (usedEvidenceTokens + tokens > maxEvidenceTokens) {
      return { error: 'EVIDENCE_BUDGET_EXCEEDED', message: '证据预算已用尽，请基于已有证据作答。' };
    }
    const paperId = canonicalDocumentKey(item.paperId || item.documentKey || '');
    const pageIndex = Number.isInteger(item.pageIndex) && item.pageIndex >= 0
      ? item.pageIndex
      : Number.isInteger(item.pageNumber) && item.pageNumber >= 1
        ? item.pageNumber - 1
        : null;
    const number = isAnnotation ? ++annotationCounter : ++noteCounter;
    const citationId = isAnnotation ? `ANN${number}` : `N${number}`;
    const citation = {
      id: `${isAnnotation ? 'ann-cite' : 'note-cite'}:${number}`,
      label: citationId,
      citationId,
      noteId,
      sourceType: isAnnotation ? 'annotation' : 'note',
      evidenceKind: isAnnotation ? 'annotation' : 'note',
      ...(paperId ? { paperId, documentKey: item.documentKey || `native-library:${paperId}` } : {}),
      ...(item.title ? { title: String(item.title) } : {}),
      pageIndex,
      previewText: trimToTokens(text, 200),
    };
    usedEvidenceTokens += tokens;
    noteByKey.set(key, citation);
    noteById.set(citationId, citation);
    return { citationId, alreadySeen: false, citation: { ...citation } };
  }

  for (const paper of options.papers ?? options.scopePapers ?? []) registerPaper(paper);
  for (const citation of options.seedCitations ?? []) registerEvidence(citation);
  return {
    registerEvidence,
    register: registerEvidence,
    registerNoteEvidence,
    registerPaper,
    resolvePaperRef,
    getByCitationId(input) {
      const match = typeof input === 'string' ? input.trim().match(/^(?:[sS]|cite:)?([1-9]\d*)$/) : null;
      const citationId = match ? `S${match[1]}` : null;
      const citation = citationId ? byId.get(citationId) : null;
      return citation ? { ...citation, citationId } : null;
    },
    getNoteByCitationId(input) {
      if (typeof input !== 'string') return null;
      const trimmed = input.trim();
      const noteMatch = trimmed.match(/^(?:[nN]|note-cite:)([1-9]\d*)$/);
      if (noteMatch) {
        const found = noteById.get(`N${noteMatch[1]}`);
        return found ? { ...found } : null;
      }
      const annMatch = trimmed.match(/^(?:ann|ANN|ann-cite:)([1-9]\d*)$/);
      if (annMatch) {
        const found = noteById.get(`ANN${annMatch[1]}`);
        return found ? { ...found } : null;
      }
      return null;
    },
    listCitations() { return Array.from(byId.values(), (citation) => ({ ...citation })); },
    listNoteCitations() { return Array.from(noteById.values(), (citation) => ({ ...citation })); },
    getBudget() {
      return {
        maxEvidenceTokens,
        usedEvidenceTokens,
        remainingEvidenceTokens: maxEvidenceTokens - usedEvidenceTokens,
        effectiveContextWindow,
        isLongDocument,
      };
    },
  };
}

module.exports = {
  createEvidenceRegistry,
  resolveEvidenceBudget,
  canonicalDocumentKey,
  cleanQuery,
  estimateTokens,
  trimToTokens,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  SHORT_DOC_MAX_EVIDENCE_TOKENS,
  LONG_DOC_MAX_EVIDENCE_TOKENS,
  LONG_DOC_MIN_CONTEXT_WINDOW,
};
