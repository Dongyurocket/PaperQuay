import type {
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatQaContext,
  QaRetrievalStep,
  QaRetrievalTrace,
  QaSynthesisChapterProgress,
  ReaderQaScopeMode,
} from '../../../types/reader';
import { readerQaStreamStore } from '../readerAssistantSidebarProps';
import {
  mergeRetrievalMetaIntoTrace,
  type RagRetrievalTraceMetadata,
} from '../readerRag';
import { canonicalPaperId } from '../../../shared/paperIdentity.cjs';
import {
  buildSynthesisChapterProgressTrace,
  upsertSynthesisChapterProgress,
} from '../longDocQaHelpers';

export interface QaRequestAttachmentSnapshot {
  paperId?: string;
  attachmentId?: string;
  sourceRevision?: number;
  contentHash?: string | null;
  scopeMode?: ReaderQaScopeMode;
}

/**
 * Safely stamps an immutable request-time attachment snapshot onto citations that clearly belong
 * to the active request's paper and revision without conflicting attachment provenance.
 * Cross-paper citations, historical citations with mismatched attachment/revision/hash, and
 * note/annotation citations are never overwritten.
 */
export function enrichCitationsWithRequestAttachmentSnapshot(
  citations: DocumentChatCitation[],
  snapshot?: QaRequestAttachmentSnapshot | null,
): DocumentChatCitation[] {
  const snapshotAttachmentId = snapshot?.attachmentId?.trim();
  if (!snapshotAttachmentId || citations.length === 0) {
    return citations;
  }
  const snapshotPaperId = canonicalPaperId(snapshot?.paperId ?? '');
  const snapshotRevision = snapshot?.sourceRevision;
  const snapshotHash = typeof snapshot?.contentHash === 'string' && snapshot.contentHash.trim()
    ? snapshot.contentHash.trim()
    : undefined;

  return citations.map((citation) => {
    if (citation.sourceType === 'note' || citation.sourceType === 'annotation') {
      return citation;
    }
    const citationPaperId = canonicalPaperId(citation.paperId || citation.documentKey || '');
    const belongsToRequestPaper = citationPaperId
      ? Boolean(snapshotPaperId) && citationPaperId === snapshotPaperId
      : snapshot?.scopeMode === 'current';
    if (!belongsToRequestPaper) {
      return citation;
    }
    if (citation.attachmentId && citation.attachmentId !== snapshotAttachmentId) {
      return citation;
    }
    if (
      citation.sourceRevision !== undefined &&
      citation.sourceRevision !== null &&
      citation.sourceRevision !== snapshotRevision
    ) {
      return citation;
    }
    const citationHash = typeof citation.contentHash === 'string' && citation.contentHash.trim()
      ? citation.contentHash.trim()
      : undefined;
    if (citationHash && snapshotHash && citationHash !== snapshotHash) {
      return citation;
    }

    const nextAttachmentId = citation.attachmentId ?? snapshotAttachmentId;
    const nextRevision =
      citation.sourceRevision !== undefined && citation.sourceRevision !== null
        ? citation.sourceRevision
        : snapshotRevision;
    const nextHash =
      citation.contentHash !== undefined && citation.contentHash !== null && citation.contentHash !== ''
        ? citation.contentHash
        : snapshot?.contentHash;
    const nextPaperId = citation.paperId || (snapshotPaperId || undefined);

    if (
      nextAttachmentId === citation.attachmentId &&
      nextRevision === citation.sourceRevision &&
      nextHash === citation.contentHash &&
      nextPaperId === citation.paperId
    ) {
      return citation;
    }

    return {
      ...citation,
      attachmentId: nextAttachmentId,
      ...(nextRevision !== undefined ? { sourceRevision: nextRevision } : {}),
      ...(nextHash !== undefined ? { contentHash: nextHash } : {}),
      ...(nextPaperId ? { paperId: nextPaperId } : {}),
    };
  });
}

export function createQaAdaptiveStreamTracker(params: {
  sessionId: string;
  messageId: string;
  fallbackQaContext: DocumentChatQaContext;
  defaultMaxRounds: number;
  initialRetrievalMeta?: Partial<RagRetrievalTraceMetadata>;
  requestAttachmentSnapshot?: QaRequestAttachmentSnapshot | null;
  isRequestCurrent: () => boolean;
  getAssistantMessage: () => DocumentChatMessage;
  setAssistantMessage: (next: DocumentChatMessage) => void;
  resetStreamedAnswer: () => void;
}) {
  const {
    sessionId, messageId, fallbackQaContext, defaultMaxRounds, initialRetrievalMeta,
    requestAttachmentSnapshot,
    isRequestCurrent, getAssistantMessage, setAssistantMessage, resetStreamedAnswer,
  } = params;

  let currentRetrievalRound = 0;
  let currentRetrievalMaxRounds = 0;
  let currentRetrievalSteps: QaRetrievalStep[] = [];
  let currentRetrievalDraftNotes: Array<{ round: number; text: string }> = [];
  let currentChapterProgress: QaSynthesisChapterProgress[] = [];
  let finalRetrievalTrace: QaRetrievalTrace | undefined;

  const updateStreamingCitations = (
    citations: DocumentChatCitation[],
    qaContextPatch?: Record<string, unknown>,
  ) => {
    if (!isRequestCurrent()) return;
    const enrichedCitations = enrichCitationsWithRequestAttachmentSnapshot(
      citations,
      requestAttachmentSnapshot,
    );
    const current = getAssistantMessage();
    const baseContext = current.qaContext ?? fallbackQaContext;
    const nextQaContext = qaContextPatch ? { ...baseContext, ...qaContextPatch } : baseContext;
    setAssistantMessage({ ...current, citations: enrichedCitations, qaContext: nextQaContext });
    readerQaStreamStore.updateMeta(sessionId, messageId, {
      citations: enrichedCitations,
      retrievalCitations: enrichedCitations,
      qaContext: nextQaContext,
    });
  };

  return {
    onRoundStart: (round: number, maxRounds: number) => {
      if (!isRequestCurrent()) return;
      currentRetrievalRound = round; currentRetrievalMaxRounds = maxRounds;
      readerQaStreamStore.updateMeta(sessionId, messageId, { retrievalRound: round, retrievalMaxRounds: maxRounds });
    },
    onToolStep: (step: QaRetrievalStep) => {
      if (!isRequestCurrent()) return;
      const index = currentRetrievalSteps.findIndex((item) => item.id === step.id && item.round === step.round);
      currentRetrievalSteps = index < 0 ? [...currentRetrievalSteps, step]
        : currentRetrievalSteps.map((item, idx) => (idx === index ? step : item));
      readerQaStreamStore.updateMeta(sessionId, messageId, {
        retrievalSteps: currentRetrievalSteps, retrievalActiveTool: step.status === 'running' ? step.tool : null,
      });
    },
    onSynthesisChapterProgress: (event: QaSynthesisChapterProgress) => {
      if (!isRequestCurrent()) return;
      currentChapterProgress = upsertSynthesisChapterProgress(currentChapterProgress, event);
      const liveTrace = mergeRetrievalMetaIntoTrace(
        buildSynthesisChapterProgressTrace({
          existingTrace: finalRetrievalTrace, round: currentRetrievalRound,
          maxRounds: currentRetrievalMaxRounds, steps: currentRetrievalSteps,
          roundNotes: currentRetrievalDraftNotes,
          evidenceCount: getAssistantMessage().citations?.length ?? 0,
          event, chapterProgress: currentChapterProgress,
        }),
        initialRetrievalMeta,
      );
      readerQaStreamStore.updateMeta(sessionId, messageId, {
        retrievalRound: event.chapterIndex, retrievalMaxRounds: event.totalChapters, retrievalTrace: liveTrace,
      });
    },
    onCitationsSnapshot: updateStreamingCitations,
    onDraftTextToStep: (round: number, text: string) => {
      if (!isRequestCurrent()) return;
      currentRetrievalDraftNotes = [...currentRetrievalDraftNotes, { round, text: text.slice(0, 400) }];
      const draftTrace: QaRetrievalTrace = mergeRetrievalMetaIntoTrace({
        ...(finalRetrievalTrace ?? {
          mode: 'adaptive',
          roundsUsed: currentRetrievalRound || round,
          maxRounds: currentRetrievalMaxRounds || defaultMaxRounds,
          toolCallCount: currentRetrievalSteps.length,
          totalEvidenceCount: getAssistantMessage().citations?.length ?? 0,
          totalDurationMs: 0,
          steps: currentRetrievalSteps,
          roundNotes: [],
        }),
        steps: currentRetrievalSteps,
        roundNotes: currentRetrievalDraftNotes,
        ...(currentChapterProgress.length > 0 ? { chapterProgress: currentChapterProgress } : {}),
      }, initialRetrievalMeta);
      resetStreamedAnswer();
      readerQaStreamStore.update(sessionId, messageId, '', {
        retrievalDraftNotes: currentRetrievalDraftNotes,
        retrievalTrace: draftTrace,
      });
    },
    onRetrievalDone: ({
      finalCitations,
      retrievalTrace,
      fallbackReason,
      provenanceSummary,
    }: {
      finalCitations?: DocumentChatCitation[];
      retrievalTrace?: QaRetrievalTrace;
      fallbackReason?: string;
      provenanceSummary?: QaRetrievalTrace['provenanceSummary'];
    }) => {
      if (!isRequestCurrent()) return;
      if (finalCitations) updateStreamingCitations(finalCitations);
      if (retrievalTrace) {
        finalRetrievalTrace = mergeRetrievalMetaIntoTrace({
          ...retrievalTrace,
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(provenanceSummary ? { provenanceSummary } : {}),
          ...(currentChapterProgress.length > 0 ? { chapterProgress: currentChapterProgress } : {}),
        }, initialRetrievalMeta);
        setAssistantMessage({ ...getAssistantMessage(), retrievalTrace: finalRetrievalTrace });
        readerQaStreamStore.updateMeta(sessionId, messageId, {
          retrievalTrace: finalRetrievalTrace,
          retrievalSteps: finalRetrievalTrace.steps,
          retrievalRound: finalRetrievalTrace.roundsUsed,
          retrievalMaxRounds: finalRetrievalTrace.maxRounds,
        });
      }
    },
  };
}
