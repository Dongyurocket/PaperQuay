import { useCallback, useEffect, useMemo, useState } from 'react';
import type { JumpToNoteAnchorEventDetail } from '../../../app/appEvents';
import type { WorkspaceItem } from '../../../types/reader';
import { isSameLocalPath } from '../documentReaderPdfPaths';
import { locationAttachmentId, selectReaderAttachment } from '../readerAttachments';

export function useReaderAttachment(
  document: WorkspaceItem,
  pendingJump?: JumpToNoteAnchorEventDetail | null,
  request?: { requestId?: number; attachmentId?: string },
  onRequestHandled?: (requestId: number) => void,
) {
  const jumpId = locationAttachmentId(pendingJump?.pdfLocation) ?? locationAttachmentId(pendingJump);
  const { sourceRevision, pdfVariants } = document;
  const [selection, setSelection] = useState<{ id?: string; revision?: number }>({
    id: request?.attachmentId, revision: sourceRevision,
  });
  const [lastRequest, setLastRequest] = useState(request);
  if (request !== lastRequest) {
    setLastRequest(request);
    if (request) setSelection({ id: request.attachmentId, revision: sourceRevision });
  }
  useEffect(() => {
    if (jumpId) setSelection({ id: jumpId, revision: sourceRevision });
  }, [jumpId, sourceRevision]);
  useEffect(() => {
    if (request?.requestId !== undefined) {
      onRequestHandled?.(request.requestId);
    }
  }, [request, onRequestHandled]);

  const selectedId = jumpId ?? (selection.revision === sourceRevision ? selection.id : undefined);
  const view = useMemo(() => selectReaderAttachment(document, selectedId), [document, selectedId]);
  const selectPath = useCallback((path: string, attachmentId?: string) => {
    const variant = pdfVariants?.find(entry => attachmentId
      ? entry.attachmentId === attachmentId : isSameLocalPath(entry.path, path));
    if (variant?.attachmentId) setSelection({ id: variant.attachmentId, revision: sourceRevision });
  }, [pdfVariants, sourceRevision]);
  return { view, selectPath };
}
