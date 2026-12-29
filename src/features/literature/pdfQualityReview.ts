import type { PdfIdentity } from '../../services/pdfQuality';
import type { LiteraturePaper } from '../../types/library';

const changedEvent = 'paperquay:pdf-quality-review';
const volatileReviews = new Map<string, string>();

function key(paper: LiteraturePaper) {
  return 'paperquay-pdf-review:' + paper.id;
}

function version(paper: LiteraturePaper) {
  return JSON.stringify([paper.updatedAt, paper.sourceRevision, paper.primaryAttachmentId]);
}

export function needsPdfReview(paper: LiteraturePaper) {
  try {
    return window.localStorage.getItem(key(paper)) === version(paper);
  } catch {
    return volatileReviews.get(paper.id) === version(paper);
  }
}

export function recordPdfReview(paper: LiteraturePaper, result: PdfIdentity) {
  if (result.paperId !== paper.id) return;
  const revision = version(paper);
  const warning = result.status !== 'consistent';
  try {
    const stored = window.localStorage.getItem(key(paper));
    if (stored === (warning ? revision : null)) return;
    if (stored) {
      const [updatedAt, sourceRevision] = JSON.parse(stored);
      if (updatedAt > paper.updatedAt || sourceRevision > (paper.sourceRevision ?? 0)) return;
    }
    if (warning) window.localStorage.setItem(key(paper), revision);
    else window.localStorage.removeItem(key(paper));
  } catch {
    if (warning) volatileReviews.set(paper.id, revision);
    else volatileReviews.delete(paper.id);
  }
  window.dispatchEvent(new window.Event(changedEvent));
}

export function subscribeToPdfReview(listener: () => void) {
  window.addEventListener(changedEvent, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener('storage', listener);
  };
}
