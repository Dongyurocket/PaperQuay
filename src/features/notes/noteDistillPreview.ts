import type { Note, NoteAnchor, UpdateNoteRequest, CreateNoteRequest } from '../../types/notes.ts';
import type { SelectedExcerpt, UiLanguage } from '../../types/reader.ts';
import type { NoteDistillMode, NoteDistillResult, distillExcerpt } from '../../services/noteDistill.ts';
import {
  buildDistilledExcerptAppendPatch,
  buildDistilledExcerptNoteCreateRequest,
} from './noteDistill.ts';

export type DistillPreviewPhase = 'editing' | 'processing' | 'ready' | 'cancelled' | 'confirmed';

export interface DistillPreviewState {
  phase: DistillPreviewPhase;
  selectedExcerpt: SelectedExcerpt;
  originalText: string;
  sourceText: string;
  title: string;
  distilledText: string;
  appendTargetId: string | null;
  reidentifyRequested: boolean;
  aiEnhanced: boolean;
  fallbackNotice: string | null;
  distillMeta?: NoteDistillResult['meta'] | null;
  distillMode: NoteDistillMode;
  userFocus: string;
  suggestedTags: string[];
  selectedTags: string[];
  kind?: string;
  activeBlockIds: string[];
  blockSourceOverrides: Record<string, string>;
  blockReidentifyingId?: string | null;
}

export function createDistillPreviewState(input: {
  selectedExcerpt: SelectedExcerpt;
  appendTarget?: Note | null;
}): DistillPreviewState {
  return {
    phase: 'editing',
    selectedExcerpt: input.selectedExcerpt,
    originalText: input.selectedExcerpt.text,
    sourceText: input.selectedExcerpt.text,
    title: '',
    distilledText: '',
    appendTargetId: input.appendTarget?.id ?? null,
    reidentifyRequested: false,
    aiEnhanced: false,
    fallbackNotice: null,
    distillMeta: null,
    distillMode: 'auto',
    userFocus: '',
    suggestedTags: [],
    selectedTags: [],
    activeBlockIds: input.selectedExcerpt.structuredBlocks?.map((block) => block.blockId) ?? [],
    blockSourceOverrides: {},
    blockReidentifyingId: null,
  };
}

export function getDistillPreviewBlocks(state: DistillPreviewState) {
  return (state.selectedExcerpt.structuredBlocks ?? [])
    .filter((block) => state.activeBlockIds.includes(block.blockId))
    .map((block) => ({ ...block, text: state.blockSourceOverrides[block.blockId] ?? block.text }));
}

/** Keep the original selection immutable while rebuilding the active source in reading order. */
export function updateDistillPreviewBlocks(
  state: DistillPreviewState,
  patch: Pick<Partial<DistillPreviewState>, 'activeBlockIds' | 'blockSourceOverrides'>,
): DistillPreviewState {
  const next = { ...state, ...patch };
  const blocks = getDistillPreviewBlocks(next);
  return {
    ...next,
    phase: 'editing',
    sourceText: blocks.map((block) => block.text).join('\n\n'),
    aiEnhanced: blocks.some((block) => next.blockSourceOverrides[block.blockId] !== undefined),
  };
}

export function buildDistillPreviewGenerationInput(
  state: DistillPreviewState,
  appendTarget?: Note | null,
): Parameters<typeof distillExcerpt>[0] {
  return {
    text: state.sourceText,
    blocks: state.selectedExcerpt.structuredBlocks?.length
      ? getDistillPreviewBlocks(state).map((block, index) => ({
          index: index + 1, type: block.blockType, page: block.pageIndex + 1,
          text: state.selectedExcerpt.structuredBlocks?.length === 1 ? state.sourceText : block.text,
        }))
      : undefined,
    sectionPath: state.selectedExcerpt.sectionPath,
    distillMode: state.distillMode,
    userFocus: state.userFocus,
    appendContext: appendTarget
      ? { cardTitle: appendTarget.title, existingSummary: appendTarget.contentText || appendTarget.content }
      : undefined,
  };
}

export function getDistillPreviewSource(state: DistillPreviewState): SelectedExcerpt {
  if (!state.selectedExcerpt.structuredBlocks?.length) {
    return { ...state.selectedExcerpt, text: state.sourceText };
  }
  const blocks = getDistillPreviewBlocks(state);
  const first = blocks[0];
  const pages = blocks.map((block) => block.pageIndex + 1);
  // A new first block must not inherit the old first block's bounding box.
  const pdfLocation = first?.blockId === state.selectedExcerpt.blockId
    ? state.selectedExcerpt.pdfLocation
    : first ? { pageNumber: first.pageIndex + 1 } : undefined;
  return {
    ...state.selectedExcerpt,
    text: state.sourceText,
    blockId: first?.blockId,
    blockIds: blocks.map((block) => block.blockId),
    structuredBlocks: blocks.map((block) => ({
      ...block, text: state.selectedExcerpt.structuredBlocks?.length === 1 ? state.sourceText : block.text,
    })),
    pageRange: pages.length ? { startPage: Math.min(...pages), endPage: Math.max(...pages) } : undefined,
    pdfLocation,
  };
}

export function markDistillPreviewProcessing(state: DistillPreviewState): DistillPreviewState {
  return { ...state, phase: 'processing', fallbackNotice: null, distillMeta: null };
}

export function markDistillPreviewReady(
  state: DistillPreviewState,
  result: NoteDistillResult & { sourceText?: string; aiEnhanced?: boolean; fallbackNotice?: string | null },
): DistillPreviewState {
  return {
    ...state,
    phase: 'ready',
    title: result.title,
    distilledText: result.text,
    sourceText: result.sourceText?.trim() || state.sourceText,
    aiEnhanced: result.aiEnhanced === true,
    fallbackNotice: result.fallbackNotice ?? null,
    distillMeta: result.meta ?? null,
    suggestedTags: [...(result.suggestedTags ?? [])],
    selectedTags: [...(result.suggestedTags ?? [])],
    kind: result.kind,
  };
}

export function cancelDistillPreview(state: DistillPreviewState): DistillPreviewState {
  return { ...state, phase: 'cancelled' };
}

export function confirmDistillPreview(state: DistillPreviewState): DistillPreviewState {
  return { ...state, phase: 'confirmed' };
}

export function buildDistillPreviewCommit(input: {
  state: DistillPreviewState;
  paperId: string;
  sourceTitle?: string;
  appendTarget?: Note | null;
  locale?: UiLanguage;
}): { kind: 'create'; request: CreateNoteRequest } | { kind: 'append'; noteId: string; patch: UpdateNoteRequest; anchor: NoteAnchor } | null {
  const { state } = input;
  if (!['ready', 'confirmed'].includes(state.phase) || !state.distilledText.trim() || !state.sourceText.trim()) {
    return null;
  }
  const selectedExcerpt = getDistillPreviewSource(state);

  if (input.appendTarget) {
    const result = buildDistilledExcerptAppendPatch({
      note: input.appendTarget,
      paperId: input.paperId,
      selectedExcerpt,
      sourceTitle: input.sourceTitle,
      distilledText: state.distilledText,
      sourceText: state.sourceText,
      aiEnhanced: state.aiEnhanced,
      selectedTags: state.selectedTags,
      locale: input.locale,
    });
    return { kind: 'append', noteId: input.appendTarget.id, ...result };
  }

  return {
    kind: 'create',
    request: buildDistilledExcerptNoteCreateRequest({
      paperId: input.paperId,
      selectedExcerpt,
      sourceTitle: input.sourceTitle,
      distilledTitle: state.title,
      distilledText: state.distilledText,
      sourceText: state.sourceText,
      aiEnhanced: state.aiEnhanced,
      locale: input.locale,
      selectedTags: state.selectedTags,
    }),
  };
}
