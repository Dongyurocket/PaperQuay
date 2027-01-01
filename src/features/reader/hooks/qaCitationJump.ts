import { locationAttachmentId, matchesAttachment } from '../readerAttachments';
import { canonicalPaperId } from '../../../shared/paperIdentity.cjs';
import { extractTextFromMineruBlock } from '../../../services/mineru';
import type { Note } from '../../../types/notes';
import type {
  DocumentChatCitation,
  PaperAnnotation,
  PdfHighlightTarget,
  PositionedMineruBlock,
  WorkspaceItem,
} from '../../../types/reader';

export function buildQaPageHighlightTarget(blockId: string, pageIndex: number): PdfHighlightTarget {
  return {
    blockId,
    pageIndex,
    bbox: [0, 0, 1000, 1000],
    bboxCoordinateSystem: 'normalized-1000',
    bboxPageSize: [1000, 1000],
  };
}

export function isValidPageIndex(pageIndex: number | null | undefined): pageIndex is number {
  return typeof pageIndex === 'number' && Number.isInteger(pageIndex) && pageIndex >= 0;
}

export type QaCitationJumpAction =
  | { kind: 'open-new-tab' }
  | { kind: 'mismatch-attachment'; openInNewTab: boolean }
  | {
      kind: 'open-note';
      noteId: string | null;
      noteTitle: string | null;
      sourceVerificationHint?: 'check-source-pdf';
      pageIndex: number | null;
      highlightTarget: PdfHighlightTarget | null;
    }
  | {
      kind: 'focus-annotation';
      annotationId: string | null;
      noteId: string | null;
      block: PositionedMineruBlock | null;
      pageIndex: number | null;
      highlightTarget: PdfHighlightTarget | null;
      openNotesPanel: boolean;
    }
  | { kind: 'focus-block'; block: PositionedMineruBlock }
  | { kind: 'focus-page'; pageIndex: number; highlightTarget: PdfHighlightTarget }
  | { kind: 'page-out-of-range'; pageIndex: number }
  | { kind: 'not-found' };

function hasSourceIdentity(source?: {
  attachmentId?: string | null;
  contentHash?: string | null;
  sourceRevision?: number | null;
} | null): boolean {
  return Boolean(
    (typeof source?.attachmentId === 'string' && source.attachmentId.trim())
    || (typeof source?.contentHash === 'string' && source.contentHash.trim())
    || (typeof source?.sourceRevision === 'number' && Number.isFinite(source.sourceRevision)),
  );
}

export function resolveQaCitationJumpAction(
  citation: DocumentChatCitation,
  context: {
    currentDocument: Pick<
      WorkspaceItem,
      'source' | 'itemKey' | 'primaryAttachmentId' | 'activeAttachmentId' | 'pdfVariants' | 'sourceRevision'
    >;
    notes?: Note[];
    annotations?: PaperAnnotation[];
    pdfPageCount?: number;
    resolveBlockById: (blockId: string) => PositionedMineruBlock | null;
    resolveBlocksOnPage: (pageIndex: number) => PositionedMineruBlock[];
  },
): QaCitationJumpAction {
  const {
    currentDocument,
    notes = [],
    annotations = [],
    pdfPageCount = 0,
    resolveBlockById,
    resolveBlocksOnPage,
  } = context;
  const citationPaperId = canonicalPaperId(citation.paperId ?? '');
  const currentPaperId = canonicalPaperId(currentDocument.itemKey ?? '');
  const isDifferentPaper = Boolean(citationPaperId && currentPaperId && citationPaperId !== currentPaperId);

  const isAnnotationCitation = citation.sourceType === 'annotation';
  const isNoteCitation = citation.sourceType === 'note' || (!isAnnotationCitation && Boolean(citation.noteId));

  if (isAnnotationCitation) {
    if (isDifferentPaper) {
      if (isValidPageIndex(citation.pageIndex)) {
        return { kind: 'open-new-tab' };
      }
      if (citation.noteId) {
        return {
          kind: 'focus-annotation',
          annotationId: null,
          noteId: citation.noteId,
          block: null,
          pageIndex: null,
          highlightTarget: null,
          openNotesPanel: true,
        };
      }
      return { kind: 'open-new-tab' };
    }

    const matchedAnnotation = citation.noteId
      ? annotations.find((item) => item.id === citation.noteId)
      : undefined;
    const matchedNote = citation.noteId
      ? notes.find((note) => note.id === citation.noteId)
      : undefined;
    const notePdfLocation = matchedNote?.pdfLocation;
    const targetBlock = matchedAnnotation ? resolveBlockById(matchedAnnotation.blockId) : null;
    const targetPageIndex = isValidPageIndex(citation.pageIndex)
      ? citation.pageIndex
      : notePdfLocation && Number.isInteger(notePdfLocation.pageNumber) && notePdfLocation.pageNumber >= 1
        ? notePdfLocation.pageNumber - 1
        : null;

    const matchedAnnotationSource = hasSourceIdentity(matchedAnnotation) ? matchedAnnotation : notePdfLocation;
    const effectiveSource = hasSourceIdentity(citation) ? citation : (matchedAnnotationSource ?? {});
    if ((targetBlock || targetPageIndex !== null) && !matchesAttachment(currentDocument, effectiveSource)) {
      return {
        kind: 'mismatch-attachment',
        openInNewTab: Boolean(locationAttachmentId(citation) && citation.paperId),
      };
    }

    if (matchedAnnotation && targetBlock) {
      return {
        kind: 'focus-annotation',
        annotationId: matchedAnnotation.id,
        noteId: null,
        block: targetBlock,
        pageIndex: targetBlock.pageIndex,
        highlightTarget: null,
        openNotesPanel: false,
      };
    }

    if (targetPageIndex !== null) {
      if (pdfPageCount > 0 && targetPageIndex >= pdfPageCount) {
        return { kind: 'page-out-of-range', pageIndex: targetPageIndex };
      }
      const highlightTarget: PdfHighlightTarget = notePdfLocation?.bbox
        ? {
            blockId: `note:${matchedNote!.id}`,
            pageIndex: targetPageIndex,
            bbox: notePdfLocation.bbox,
            bboxCoordinateSystem: notePdfLocation.bboxCoordinateSystem ?? 'normalized-1000',
            bboxPageSize: notePdfLocation.bboxPageSize ?? [1000, 1000],
          }
        : buildQaPageHighlightTarget(
            `qa-citation-ann:${citation.noteId || citation.id || citation.label}:${targetPageIndex}`,
            targetPageIndex,
          );
      return {
        kind: 'focus-annotation',
        annotationId: matchedAnnotation?.id ?? null,
        noteId: matchedNote?.id ?? citation.noteId ?? null,
        block: null,
        pageIndex: targetPageIndex,
        highlightTarget,
        openNotesPanel: false,
      };
    }

    return {
      kind: 'focus-annotation',
      annotationId: matchedAnnotation?.id ?? null,
      noteId: matchedNote?.id ?? citation.noteId ?? null,
      block: null,
      pageIndex: null,
      highlightTarget: null,
      openNotesPanel: true,
    };
  }

  if (isNoteCitation) {
    const matchedNote = citation.noteId
      ? notes.find((note) => note.id === citation.noteId) ?? null
      : null;
    const noteTitle = matchedNote?.title?.trim() || citation.title?.trim() || citation.paperTitle?.trim() || null;
    const effectiveNoteSource = hasSourceIdentity(citation)
      ? citation
      : (hasSourceIdentity(matchedNote?.pdfLocation) ? matchedNote!.pdfLocation! : citation);
    const sourceMismatch = !isDifferentPaper && isValidPageIndex(citation.pageIndex) &&
      !matchesAttachment(currentDocument, effectiveNoteSource);
    let targetPageIndex: number | null = null;
    let highlightTarget: PdfHighlightTarget | null = null;

    if (
      !isDifferentPaper &&
      isValidPageIndex(citation.pageIndex) &&
      !sourceMismatch &&
      (pdfPageCount <= 0 || citation.pageIndex < pdfPageCount)
    ) {
      targetPageIndex = citation.pageIndex;
      highlightTarget = buildQaPageHighlightTarget(
        `qa-citation-note:${citation.noteId || citation.id || citation.label}:${citation.pageIndex}`,
        citation.pageIndex,
      );
    }

    return {
      kind: 'open-note',
      noteId: matchedNote?.id ?? citation.noteId ?? null,
      noteTitle,
      ...(sourceMismatch ? { sourceVerificationHint: 'check-source-pdf' as const } : {}),
      pageIndex: targetPageIndex,
      highlightTarget,
    };
  }

  if (isDifferentPaper) {
    return { kind: 'open-new-tab' };
  }

  if (!matchesAttachment(currentDocument, citation)) {
    return {
      kind: 'mismatch-attachment',
      openInNewTab: Boolean(locationAttachmentId(citation) && citation.paperId),
    };
  }

  const samePageBlocks =
    citation.pageIndex !== null && citation.pageIndex !== undefined
      ? resolveBlocksOnPage(citation.pageIndex)
      : [];
  const samePageBodyBlock =
    samePageBlocks.find((block) => block.type !== 'title') ?? samePageBlocks[0] ?? null;
  const targetBlock =
    (citation.blockId ? resolveBlockById(citation.blockId) : null) ?? samePageBodyBlock;

  if (!targetBlock) {
    if (isValidPageIndex(citation.pageIndex)) {
      if (pdfPageCount > 0 && citation.pageIndex >= pdfPageCount) {
        return { kind: 'page-out-of-range', pageIndex: citation.pageIndex };
      }
      return {
        kind: 'focus-page',
        pageIndex: citation.pageIndex,
        highlightTarget: buildQaPageHighlightTarget(
          `qa-citation-page:${citation.id || citation.label}:${citation.pageIndex}`,
          citation.pageIndex,
        ),
      };
    }
    return { kind: 'not-found' };
  }

  return { kind: 'focus-block', block: targetBlock };
}

export function resolveAskAiBlockText(
  block: PositionedMineruBlock,
  getOverrideMarkdown?: (blockId: string) => string | undefined,
): string {
  const override = getOverrideMarkdown?.(block.blockId)?.trim();
  return override || extractTextFromMineruBlock(block).trim();
}
