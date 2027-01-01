import { memo, useMemo } from 'react';
import { useReaderHoverStore } from '../../stores/useReaderHoverStore';
import type {
  PaperAnnotation,
  PdfHighlightTarget,
  PositionedMineruBlock,
} from '../../types/reader';
import { bboxToCssStyle, type PageSize } from '../../utils/bbox';
import { cn } from '../../utils/cn';
import { resolveBBoxBaseSize } from './pdfViewerUtils';

type LocaleText = (zh: string, en: string) => string;

interface PdfPageOverlayProps {
  pageIndex: number;
  originalPage: PageSize;
  renderedPage: PageSize;
  pageBlocks: PositionedMineruBlock[];
  pageAnnotations: PaperAnnotation[];
  activeBlockId: string | null;
  hoveredBlockId?: string | null;
  tabId?: string;
  selectedAnnotationId: string | null;
  activeHighlight: PdfHighlightTarget | null;
  activeHighlightSource: PdfHighlightTarget | PositionedMineruBlock | null;
  allowLinkedInteractions: boolean;
  onAnnotationSelect?: (annotationId: string) => void;
  l: LocaleText;
}

export const PdfPageOverlay = memo(function PdfPageOverlay({
  pageIndex,
  originalPage,
  renderedPage,
  pageBlocks,
  pageAnnotations,
  activeBlockId,
  hoveredBlockId = null,
  tabId,
  selectedAnnotationId,
  activeHighlight,
  activeHighlightSource,
  allowLinkedInteractions,
  onAnnotationSelect,
  l,
}: PdfPageOverlayProps) {
  const pageBlockIdSet = useMemo(() => {
    const set = new Set<string>();
    for (const block of pageBlocks) {
      set.add(block.blockId);
    }
    return set;
  }, [pageBlocks]);

  const storeHoveredBlockId = useReaderHoverStore((state) => {
    if (!tabId) {
      return null;
    }
    const currentHovered = state.hoveredBlockByTab[tabId] ?? null;
    return currentHovered && pageBlockIdSet.has(currentHovered) ? currentHovered : null;
  });

  const effectiveHoveredBlockId = tabId ? storeHoveredBlockId : hoveredBlockId;

  return (
    <div className="paperquay-page-overlay relative h-full w-full pointer-events-none">
      {pageBlocks.map((block) => {
        const isHovered = effectiveHoveredBlockId === block.blockId;
        const isActive = activeBlockId === block.blockId;

        if (!isHovered && !isActive) {
          return null;
        }

        return (
          <div
            key={block.blockId}
            aria-label={block.blockId}
            className={cn(
              'absolute rounded-lg border transition-all duration-150',
              isHovered && 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[color-mix(in_srgb,var(--pq-warning)_18%,transparent)]',
              isActive &&
                'border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--pq-accent)_14%,transparent)] shadow-[0_0_0_1px_rgba(99,102,241,0.18)]',
            )}
            style={bboxToCssStyle(
              block.bbox!,
              resolveBBoxBaseSize(block, originalPage),
              renderedPage,
            )}
          />
        );
      })}

      {pageAnnotations.map((annotation, index) => {
        const isNoteAnchor = annotation.id.startsWith('note-anchor:');
        const annotationStyle = bboxToCssStyle(
          annotation.bbox,
          resolveBBoxBaseSize(annotation, originalPage),
          renderedPage,
        );
        const annotationTitle =
          annotation.note ||
          annotation.quote ||
          l(`批注 ${index + 1}`, `Annotation ${index + 1}`);

        if (isNoteAnchor) {
          return (
            <div
              key={annotation.id}
              className={cn(
                'pointer-events-none absolute rounded-lg border-2 transition-all duration-150',
                selectedAnnotationId === annotation.id
                  ? 'border-[var(--pq-warning)] bg-[color-mix(in_srgb,var(--pq-warning)_18%,transparent)] shadow-[0_0_0_1px_rgba(245,158,11,0.20)]'
                  : 'border-[color-mix(in_srgb,var(--pq-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--pq-warning)_10%,transparent)]',
              )}
              style={annotationStyle}
              title={annotationTitle}
            >
              {allowLinkedInteractions ? (
                <button
                  type="button"
                  data-annotation-ui="true"
                  onPointerDown={(event) => {
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onAnnotationSelect?.(annotation.id);
                  }}
                  className="pointer-events-auto absolute -right-1.5 -top-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--pq-warning-button-bg)] px-1 text-[11px] font-semibold text-[var(--pq-warning-button-text)] shadow-sm transition hover:bg-[var(--pq-warning-button-bg-hover)]"
                  title={annotationTitle}
                >
                  {index + 1}
                </button>
              ) : null}
            </div>
          );
        }

        return (
          <button
            key={annotation.id}
            type="button"
            data-annotation-ui="true"
            onPointerDown={(event) => {
              event.stopPropagation();
            }}
            onClick={(event) => {
              event.stopPropagation();
              onAnnotationSelect?.(annotation.id);
            }}
            className={cn(
              'absolute rounded-lg border-2 transition-all duration-150',
              allowLinkedInteractions ? 'pointer-events-auto' : 'pointer-events-none',
              selectedAnnotationId === annotation.id
                ? 'border-[var(--pq-warning)] bg-[color-mix(in_srgb,var(--pq-warning)_18%,transparent)] shadow-[0_0_0_1px_rgba(245,158,11,0.20)]'
                : 'border-[color-mix(in_srgb,var(--pq-warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--pq-warning)_10%,transparent)] hover:bg-[color-mix(in_srgb,var(--pq-warning)_16%,transparent)]',
            )}
            style={annotationStyle}
            title={annotationTitle}
          >
            <span className="absolute -right-1.5 -top-1.5 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--pq-warning-button-bg)] px-1 text-[11px] font-semibold text-[var(--pq-warning-button-text)] shadow-sm">
              {index + 1}
            </span>
          </button>
        );
      })}

      {activeHighlight && activeHighlight.pageIndex === pageIndex && activeHighlightSource ? (
        <div
          className="absolute z-[5] rounded-lg border-2 border-[var(--pq-accent)] bg-[color-mix(in_srgb,var(--pq-accent)_18%,transparent)] shadow-[0_0_0_1px_rgba(79,70,229,0.18)]"
          style={bboxToCssStyle(
            activeHighlight.bbox,
            resolveBBoxBaseSize(activeHighlightSource, originalPage),
            renderedPage,
          )}
        />
      ) : null}
    </div>
  );
});
