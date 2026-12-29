import type { WorkspaceItem } from '../../types/reader';

export function resolveDirtyReaderEditor(
  pinned: WorkspaceItem | undefined,
  requested: WorkspaceItem,
  removed: boolean,
) {
  if (!pinned) return { view: requested, deferred: removed };

  const activeId = pinned.activeAttachmentId;
  const previous = pinned.pdfVariants?.find(entry => entry.attachmentId === activeId);
  const active = requested.pdfVariants?.find(entry => entry.attachmentId === activeId);
  if (removed || requested.workspaceId !== pinned.workspaceId ||
      requested.activeAttachmentId !== activeId || requested.sourceRevision !== pinned.sourceRevision ||
      requested.localPdfPath !== pinned.localPdfPath || requested.sourcePaused !== pinned.sourcePaused ||
      !active || active.path !== previous?.path ||
      (previous?.contentHash && active.contentHash && previous.contentHash !== active.contentHash)) {
    return { view: pinned, deferred: true };
  }

  return {
    view: {
      ...pinned,
      attachmentFilename: active.name,
      pdfVariants: requested.pdfVariants,
      translatedAttachmentId: requested.translatedAttachmentId,
      translatedPdfPath: requested.translatedPdfPath,
    },
    deferred: false,
  };
}
