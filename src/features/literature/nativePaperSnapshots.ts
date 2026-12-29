import type { LiteraturePaper } from '../../types/library';
import { NATIVE_PAPER_UPDATED_EVENT, type NativePaperUpdatedEventDetail } from './libraryEvents';

/** Source replacement starts a new generation. Metadata edits advance updatedAt within it. */
export function newestPaperSnapshot(current: LiteraturePaper | undefined | null, incoming: LiteraturePaper) {
  if (!current) return incoming;
  const generation = (incoming.sourceRevision ?? 0) - (current.sourceRevision ?? 0);
  if (generation !== 0) return generation > 0 ? incoming : current;
  return Number.isFinite(current.updatedAt) &&
    (!Number.isFinite(incoming.updatedAt) || incoming.updatedAt < current.updatedAt) ? current : incoming;
}

/** Keep the query's membership and sort order when another read has newer row contents. */
export function reconcilePaperQuery(current: LiteraturePaper[], incoming: LiteraturePaper[]) {
  if (current.length === 0 || incoming.length === 0) return incoming;
  const existing = new Map(current.map(paper => [paper.id, paper]));
  return incoming.map(paper => newestPaperSnapshot(existing.get(paper.id), paper));
}

/** Order reads by request. A notification received mid-read wins ties and unversioned results. */
export function createPaperSnapshotReads(load: (paperId: string) => Promise<LiteraturePaper | null>) {
  const pending = new Map<string, { notified?: LiteraturePaper }>();
  return {
    noteUpdate(paper: LiteraturePaper) {
      const request = pending.get(paper.id);
      if (request) request.notified = paper;
    },
    async read(paperId: string) {
      const request: { notified?: LiteraturePaper } = {};
      pending.set(paperId, request);
      try {
        const paper = await load(paperId);
        if (pending.get(paperId) !== request) return undefined;
        if (request.notified && (!paper || newestPaperSnapshot(paper, request.notified) === request.notified)) {
          return undefined;
        }
        return paper?.id === paperId ? paper : null;
      } finally {
        if (pending.get(paperId) === request) pending.delete(paperId);
      }
    },
  };
}

export function subscribeNativePaperSnapshots(
  reads: ReturnType<typeof createPaperSnapshotReads>,
  accept: (paper: LiteraturePaper) => boolean,
  remap?: (paperId: string, paths: Record<string, string>) => void,
) {
  let subscribed = true;
  const receive = (event: Event) => {
    const detail = (event as CustomEvent<Partial<NativePaperUpdatedEventDetail> & { paperId?: string }>).detail;
    const paper = detail?.paper;
    const paperId = paper?.id ?? detail?.paperId;
    if (!paperId) return;
    // The rename is a completed file operation even if a later metadata edit is already visible.
    if (detail.pathMap) remap?.(paperId, detail.pathMap);
    if (!paper || !Number.isFinite(paper.updatedAt)) {
      void reads.read(paperId).then(fresh => {
        if (subscribed && fresh) accept(fresh);
      }).catch(error => console.warn('Failed to refresh a library paper', error));
    } else if (accept(paper)) {
      reads.noteUpdate(paper);
    }
  };
  window.addEventListener(NATIVE_PAPER_UPDATED_EVENT, receive);
  return () => {
    subscribed = false;
    window.removeEventListener(NATIVE_PAPER_UPDATED_EVENT, receive);
  };
}
