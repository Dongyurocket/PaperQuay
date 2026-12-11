export const MAX_RAG_QUERY_TOTAL_CHARS = 1_500;
export const MAX_SELECTION_TRANSLATE_CHUNK_CHARS = 6_000;
export const MAX_SELECTION_TRANSLATE_CHUNKS = 8;
export const MAX_SELECTION_PREVIEW_CHARS = 1_200;
export const MAX_ANNOTATION_QUOTE_CHARS = 2_000;

export interface ExcerptPreviewResult {
  previewText: string;
  truncated: boolean;
  totalChars: number;
  omittedChars: number;
}

function snapCutBackward(text: string, maxIndex: number, minIndex: number): number {
  if (maxIndex >= text.length) return text.length;
  const lineBreak = text.lastIndexOf('\n', maxIndex);
  if (lineBreak >= minIndex) return lineBreak;
  const sentenceMatch = text.slice(minIndex, maxIndex).match(/[\s\S]*[。！？.!?]/);
  if (sentenceMatch && sentenceMatch[0].length > 0) {
    return minIndex + sentenceMatch[0].length;
  }
  const spaceBreak = text.lastIndexOf(' ', maxIndex);
  if (spaceBreak >= minIndex) return spaceBreak;
  return maxIndex;
}

function snapCutForward(text: string, minIndex: number, maxIndex: number): number {
  if (minIndex <= 0) return 0;
  const lineBreak = text.indexOf('\n', minIndex);
  if (lineBreak >= 0 && lineBreak <= maxIndex) return lineBreak + 1;
  const spaceBreak = text.indexOf(' ', minIndex);
  if (spaceBreak >= 0 && spaceBreak <= maxIndex) return spaceBreak + 1;
  return minIndex;
}

/**
 * Compress a long excerpt for RAG query / embedding input while retaining both
 * head and tail context plus a compact midpoint sentence when budget allows.
 */
export function compressExcerptForRagQuery(
  excerptText: string,
  maxChars: number = MAX_RAG_QUERY_TOTAL_CHARS,
): string {
  const normalized = excerptText.replace(/\r\n?/g, '\n').trim();
  const limit = Math.max(0, Math.floor(maxChars));
  if (!normalized || limit <= 0) return '';
  if (normalized.length <= limit) return normalized;
  if (limit <= 40) return normalized.slice(0, limit).trimEnd();

  const sep = '\n...\n';
  const available = limit - sep.length;
  if (available <= 20) return normalized.slice(0, limit).trimEnd();

  const headTarget = Math.floor(available * 0.6);
  const tailTarget = available - headTarget;
  const headCut = snapCutBackward(normalized, headTarget, Math.floor(headTarget * 0.6));
  const head = normalized.slice(0, headCut).trimEnd();

  const rawTailStart = Math.max(headCut, normalized.length - tailTarget);
  const tailStart = snapCutForward(
    normalized,
    rawTailStart,
    Math.min(normalized.length, rawTailStart + Math.floor(tailTarget * 0.3)),
  );
  const tail = normalized.slice(tailStart).trimStart();

  const combined = tail ? `${head}${sep}${tail}` : head;
  return combined.length <= limit ? combined : combined.slice(0, limit).trimEnd();
}

/**
 * Cap rendered Markdown preview text for floating quick-action popovers and
 * sidebar capsules so 500k selections never stall KaTeX/Markdown rendering.
 */
export function buildExcerptPreview(
  text: string,
  maxChars: number = MAX_SELECTION_PREVIEW_CHARS,
): ExcerptPreviewResult {
  const normalized = String(text ?? '');
  const totalChars = normalized.length;
  if (totalChars <= maxChars) {
    return {
      previewText: normalized,
      truncated: false,
      totalChars,
      omittedChars: 0,
    };
  }
  const cut = snapCutBackward(normalized, maxChars, Math.floor(maxChars * 0.7));
  const previewText = `${normalized.slice(0, cut).trimEnd()}…`;
  return {
    previewText,
    truncated: true,
    totalChars,
    omittedChars: Math.max(0, totalChars - cut),
  };
}

/**
 * Cap persisted annotation quotes stored in localStorage paperHistory so large
 * selections never exhaust browser storage quota.
 */
export function capAnnotationQuote(
  text: string,
  maxChars: number = MAX_ANNOTATION_QUOTE_CHARS,
): string {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length <= maxChars) return trimmed;
  const cut = snapCutBackward(trimmed, maxChars - 1, Math.floor((maxChars - 1) * 0.75));
  return `${trimmed.slice(0, cut).trimEnd()}…`;
}

/**
 * Split oversized selected excerpts into paragraph-aligned chunks for
 * sequential selection translation without hitting upstream context limits.
 */
export function splitSelectionForTranslation(
  text: string,
  maxChunkChars: number = MAX_SELECTION_TRANSLATE_CHUNK_CHARS,
): string[] {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const limit = Math.max(500, Math.floor(maxChunkChars));
  if (normalized.length <= limit) return [normalized];

  const paragraphs = normalized.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const rawParagraph of paragraphs) {
    const paragraph = rawParagraph.trim();
    if (!paragraph) continue;

    if (paragraph.length > limit) {
      flush();
      let offset = 0;
      while (offset < paragraph.length) {
        const remaining = paragraph.length - offset;
        if (remaining <= limit) {
          const tailPiece = paragraph.slice(offset).trim();
          if (tailPiece) chunks.push(tailPiece);
          break;
        }
        // Pass limit + 1 chars so snapCutBackward does not short-circuit on maxIndex >= text.length.
        const windowSlice = paragraph.slice(offset, offset + limit + 1);
        const localCut = snapCutBackward(
          windowSlice,
          limit,
          Math.floor(limit * 0.6),
        );
        const step = Math.max(1, Math.min(limit, localCut));
        const piece = paragraph.slice(offset, offset + step).trim();
        if (piece) chunks.push(piece);
        offset += step;
      }
      continue;
    }

    const candidate = current ? `${current}\n\n${paragraph}` : paragraph;
    if (candidate.length > limit) {
      flush();
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  flush();
  return chunks;
}
