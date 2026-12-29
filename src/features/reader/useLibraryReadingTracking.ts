import { useCallback, useEffect, useRef } from 'react';
import { invoke } from '../../platform/electron/core.ts';
import { LIBRARY_READING_UPDATED_EVENT, NATIVE_PAPER_UPDATED_EVENT, type NativePaperUpdatedEventDetail } from '../literature/libraryEvents.ts';
import type { PdfScrollPosition, WorkspaceItem } from '../../types/reader';
import { createLibraryReadingWriter, libraryReadingProgress, nativeLibraryPaperId } from './libraryReadingProgress.ts';

export function useLibraryReadingTracking(options: {
  document: WorkspaceItem;
  expectedWorkspaceId: string;
  active: boolean;
  sourceKey: string;
  pageCount: number;
  position: PdfScrollPosition | null;
}) {
  const valid = useRef(false);
  const writerRef = useRef<ReturnType<typeof createLibraryReadingWriter> | null>(null);
  if (!writerRef.current) {
    writerRef.current = createLibraryReadingWriter(async (request) => {
      const updated = await invoke<boolean>('library_record_reading', { request });
      if (updated) {
        window.dispatchEvent(new CustomEvent(LIBRARY_READING_UPDATED_EVENT, { detail: request }));
      }
    });
  }
  const writer = writerRef.current;
  const { activeAttachmentId, primaryAttachmentId } = options.document;
  const sourceRevision = activeAttachmentId ? options.document.sourceRevision ?? 0 : undefined;
  const currentPrimary = !activeAttachmentId || activeAttachmentId === primaryAttachmentId;
  const paperId = currentPrimary && options.active && options.sourceKey && options.document.workspaceId === options.expectedWorkspaceId
    ? nativeLibraryPaperId(options.document)
    : null;

  useEffect(() => {
    if (!paperId) return undefined;
    valid.current = true;
    writer.record({ paperId, attachmentId: activeAttachmentId, sourceRevision, lastReadAt: Date.now() });
    const invalidate = (event: Event) => {
      const paper = (event as CustomEvent<NativePaperUpdatedEventDetail>).detail?.paper;
      if (paper?.id === paperId && (paper.sourceRevision ?? 0) > (sourceRevision ?? 0)) {
        valid.current = false;
        writer.discard();
      }
    };
    window.addEventListener(NATIVE_PAPER_UPDATED_EVENT, invalidate);
    writer.flush();
    const flush = () => writer.flush();
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener(NATIVE_PAPER_UPDATED_EVENT, invalidate);
      window.removeEventListener('beforeunload', flush);
      flush();
      valid.current = false;
    };
  }, [activeAttachmentId, sourceRevision, paperId, writer]);

  const recordPosition = useCallback((position: PdfScrollPosition) => {
    if (!valid.current || !paperId || position.sourceKey !== options.sourceKey) return;
    const progress = libraryReadingProgress(position, options.pageCount);
    if (progress === null) return;
    writer.record({ paperId, attachmentId: activeAttachmentId, sourceRevision, lastReadAt: Date.now(), readingProgress: progress });
  }, [activeAttachmentId, sourceRevision, paperId, options.pageCount, options.sourceKey, writer]);

  useEffect(() => {
    if (options.position) {
      recordPosition(options.position);
    } else if (options.pageCount === 1 && options.sourceKey) {
      recordPosition({ sourceKey: options.sourceKey, page: 1, top: 0, left: 0, pageOffsetTop: 0, updatedAt: Date.now() });
    }
  }, [options.pageCount, options.position, options.sourceKey, recordPosition]);

  return recordPosition;
}
