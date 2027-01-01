import type { JumpToNoteAnchorEventDetail } from '../../app/appEvents';
import type { PaperHistoryRecord, WorkspaceItem } from '../../types/reader';

type ReaderSource = Pick<WorkspaceItem, 'primaryAttachmentId' | 'activeAttachmentId' | 'pdfVariants' | 'sourceRevision'> & { source: string };

export function mapAnchorJump(
  detail: JumpToNoteAnchorEventDetail,
  mapping: { attachmentId: string; pageNumber: number; contentHash: string; exact: boolean } | null,
): JumpToNoteAnchorEventDetail {
  if (!mapping) return detail;
  const { pageNumber, attachmentId, contentHash, exact } = mapping;
  const pdfLocation = {
    ...(exact ? detail.pdfLocation : {}),
    pageNumber, attachmentId, contentHash,
  };
  return { ...detail, blockId: null, pageIndex: pageNumber - 1, pdfLocation };
}

export function selectReaderAttachment(item: WorkspaceItem, id?: string): WorkspaceItem {
  const variant = id && item.pdfVariants?.find(entry => entry.attachmentId === id);
  if (!variant || id === item.activeAttachmentId) return item;
  return {
    ...item,
    activeAttachmentId: id,
    localPdfPath: variant.path,
    attachmentFilename: variant.name,
  };
}

export function canUseOriginal(item: WorkspaceItem): boolean {
  return item.source !== 'native-library' || (!item.sourcePaused &&
    item.primaryAttachmentId !== null &&
    (!item.activeAttachmentId || item.activeAttachmentId === item.primaryAttachmentId));
}

export function attachmentSource(item: ReaderSource) {
  const attachmentId = item.activeAttachmentId ?? item.primaryAttachmentId;
  if (!attachmentId) return {};
  const variant = item.pdfVariants?.find(entry => entry.attachmentId === attachmentId);
  return { attachmentId, sourceRevision: item.sourceRevision, contentHash: variant?.contentHash };
}

export function locationAttachmentId(location?: object | null) {
  if (location && 'attachmentId' in location && typeof location.attachmentId === 'string') {
    return location.attachmentId;
  }
  return undefined;
}

export function matchesAttachment(item: ReaderSource, source: object): boolean {
  if (item.source !== 'native-library') return true;
  const active = attachmentSource(item);
  const candidate = source as {
    attachmentId?: unknown;
    contentHash?: unknown;
    sourceRevision?: unknown;
  };
  const attachmentId = typeof candidate.attachmentId === 'string' && candidate.attachmentId.trim()
    ? candidate.attachmentId.trim()
    : undefined;
  const contentHash = typeof candidate.contentHash === 'string' && candidate.contentHash.trim()
    ? candidate.contentHash.trim()
    : undefined;
  const sourceRevision = typeof candidate.sourceRevision === 'number' && Number.isFinite(candidate.sourceRevision)
    ? candidate.sourceRevision
    : undefined;
  const activeAttachmentId = typeof active.attachmentId === 'string' && active.attachmentId.trim()
    ? active.attachmentId.trim()
    : undefined;
  const activeContentHash = typeof active.contentHash === 'string' && active.contentHash.trim()
    ? active.contentHash.trim()
    : undefined;
  const activeSourceRevision = typeof active.sourceRevision === 'number' && Number.isFinite(active.sourceRevision)
    ? active.sourceRevision
    : undefined;

  if (attachmentId && activeAttachmentId && attachmentId !== activeAttachmentId) {
    return false;
  }
  if (contentHash && activeContentHash && contentHash !== activeContentHash) {
    return false;
  }
  if (sourceRevision !== undefined && activeSourceRevision !== undefined && sourceRevision !== activeSourceRevision) {
    return false;
  }

  if (attachmentId) {
    return attachmentId === activeAttachmentId;
  }
  return !item.sourceRevision && item.primaryAttachmentId !== null &&
    (!item.activeAttachmentId || item.activeAttachmentId === item.primaryAttachmentId);
}

// Viewer callbacks use local paths. Resolve them through the saved attachment list
// before displaying a history entry, including when two paths have traded places.
export function attachmentHistory(
  history: Pick<PaperHistoryRecord, 'document' | 'pdfScrollPositions' | 'pdfReadingHeatmaps'> | null,
  item: WorkspaceItem,
) {
  const previous = history?.document;
  function restore<T extends { sourceKey: string; page?: number }>(entries: Record<string, T> = {}) {
    const result: Record<string, T> = {};
    for (const [key, value] of Object.entries(entries)) {
      const old = previous?.pdfVariants?.find(entry => key === 'local:' + entry.path);
      const id = old?.attachmentId ?? (key.startsWith('attachment:') ? key.slice(11) : undefined);
      const target = item.pdfVariants?.find(entry => id
        ? entry.attachmentId === id
        : !item.sourceRevision && key === 'local:' + entry.path);
      if (target && (!old?.contentHash || !target.contentHash || old.contentHash === target.contentHash)) {
        if (value.page && target.pageCount && value.page > target.pageCount) continue;
        const sourceKey = 'local:' + target.path;
        result[sourceKey] = { ...value, sourceKey };
      } else if (id && !target) {
        const sourceKey = 'attachment:' + id;
        result[sourceKey] = { ...value, sourceKey };
      }
    }
    return result;
  }
  return {
    pdfScrollPositions: restore(history?.pdfScrollPositions),
    pdfReadingHeatmaps: restore(history?.pdfReadingHeatmaps),
  };
}
