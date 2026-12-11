import { canonicalPaperId } from '../../shared/paperIdentity.cjs';
import type { LiteraturePaper } from '../../types/library';
import type {
  DocumentChatCitation,
  OpenAICompatibleQaOptions,
  ReaderQaScopeMode,
} from '../../types/reader';

export interface BuildAdaptiveRetrievalOptionsInput {
  maxRounds: number;
  scopeMode: ReaderQaScopeMode;
  currentDocumentKey: string;
  selectedPaperIds: string[];
  notePaperCandidates: LiteraturePaper[];
  embedding: Record<string, unknown>;
  seedCitations: DocumentChatCitation[];
  supportsVision?: boolean;
  tokenBudget?: number;
}

export function buildAdaptiveRetrievalOptions(
  params: BuildAdaptiveRetrievalOptionsInput,
): NonNullable<OpenAICompatibleQaOptions['adaptiveRetrieval']> {
  const allowedPaperIds =
    params.scopeMode === 'selected'
      ? Array.from(new Set(params.selectedPaperIds.map((id) => canonicalPaperId(id)).filter(Boolean)))
      : undefined;
  const allowedSet = allowedPaperIds ? new Set(allowedPaperIds) : null;
  const scopePapers = allowedSet
    ? params.notePaperCandidates.filter((paper) => allowedSet.has(canonicalPaperId(paper.id)))
    : params.notePaperCandidates;

  return {
    enabled: true,
    maxRounds: params.maxRounds,
    maxToolCalls: 10,
    maxEvidenceTokens: params.tokenBudget === undefined ? 16_000 : Math.max(1, Math.min(16_000, Math.floor(params.tokenBudget * 0.6))),
    ...(params.supportsVision ? { supportsVision: true } : {}),
    scopeMode: params.scopeMode,
    currentDocumentKey: params.currentDocumentKey,
    ...(allowedPaperIds ? { allowedPaperIds } : {}),
    scopePapers: scopePapers as unknown as Array<Record<string, unknown>>,
    embedding: params.embedding,
    seedCitations: params.seedCitations,
  };
}
