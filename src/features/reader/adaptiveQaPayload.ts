import { canonicalPaperId } from '../../shared/paperIdentity.cjs';
import type { LiteraturePaper } from '../../types/library';
import type {
  DocumentChatCitation,
  OpenAICompatibleQaOptions,
  RagLongDocType,
  ReaderQaScopeMode,
} from '../../types/reader';

const DEFAULT_CONTEXT_WINDOW_FALLBACK = 64_000;
const LONG_DOC_PAGE_THRESHOLD = 50;
const LONG_DOC_MIN_CONTEXT_WINDOW = 64_000;
const SHORT_DOC_MAX_EVIDENCE_TOKENS = 16_000;
const LONG_DOC_MAX_EVIDENCE_TOKENS = 32_000;
const LONG_DOC_DEFAULT_TOKEN_BUDGET = 53_334;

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
  isLongDocument?: boolean;
  pageCount?: number;
  docType?: RagLongDocType;
  structureConfidence?: number;
  outlinePreferred?: boolean;
  contextWindow?: number;
  selectedNodeIds?: string[];
  selectedSectionPathPrefix?: string;
  lockedSectionTitle?: string;
  lockedSectionContent?: string;
  lockedSectionPrefix?: string;
  rewrittenQuery?: string;
  includeLongDocTools?: boolean;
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

  const pageCount =
    typeof params.pageCount === 'number' && Number.isFinite(params.pageCount) && params.pageCount > 0
      ? Math.trunc(params.pageCount)
      : undefined;
  const isLongDocument =
    params.isLongDocument === true || (pageCount !== undefined && pageCount >= LONG_DOC_PAGE_THRESHOLD);
  const rawContextWindow =
    typeof params.contextWindow === 'number' &&
    Number.isFinite(params.contextWindow) &&
    params.contextWindow > 0
      ? Math.trunc(params.contextWindow)
      : undefined;
  const effectiveContextWindow = rawContextWindow ?? DEFAULT_CONTEXT_WINDOW_FALLBACK;
  const useLongDocScaling = isLongDocument && effectiveContextWindow >= LONG_DOC_MIN_CONTEXT_WINDOW;

  const rawRounds = Number.isFinite(params.maxRounds) ? Math.trunc(params.maxRounds) : 4;
  const effectiveMaxRounds = useLongDocScaling
    ? Math.min(6, Math.max(5, rawRounds))
    : Math.min(6, Math.max(2, rawRounds));
  const maxToolCalls = useLongDocScaling
    ? Math.min(18, effectiveMaxRounds * 3)
    : effectiveMaxRounds <= 4
      ? 10
      : Math.min(16, effectiveMaxRounds * 3);

  const maxEvidenceTokens = useLongDocScaling
    ? Math.max(
        1,
        Math.min(
          LONG_DOC_MAX_EVIDENCE_TOKENS,
          Math.floor((params.tokenBudget ?? LONG_DOC_DEFAULT_TOKEN_BUDGET) * 0.6),
        ),
      )
    : params.tokenBudget === undefined
      ? SHORT_DOC_MAX_EVIDENCE_TOKENS
      : Math.max(1, Math.min(SHORT_DOC_MAX_EVIDENCE_TOKENS, Math.floor(params.tokenBudget * 0.6)));

  const selectedNodeIds = Array.isArray(params.selectedNodeIds)
    ? Array.from(new Set(params.selectedNodeIds.map((id) => String(id).trim()).filter(Boolean)))
    : [];
  const selectedSectionPathPrefix = params.selectedSectionPathPrefix?.trim() || undefined;
  const lockedSectionTitle = params.lockedSectionTitle?.trim() || undefined;
  const lockedSectionContent = params.lockedSectionContent?.trim() || undefined;
  const lockedSectionPrefix = params.lockedSectionPrefix?.trim() || undefined;
  const rewrittenQuery = params.rewrittenQuery?.trim() || undefined;

  return {
    enabled: true,
    maxRounds: effectiveMaxRounds,
    maxToolCalls,
    maxEvidenceTokens,
    ...(rawContextWindow !== undefined ? { contextWindow: rawContextWindow } : {}),
    ...(params.supportsVision ? { supportsVision: true } : {}),
    scopeMode: params.scopeMode,
    currentDocumentKey: params.currentDocumentKey,
    ...(allowedPaperIds ? { allowedPaperIds } : {}),
    scopePapers: scopePapers as unknown as Array<Record<string, unknown>>,
    embedding: params.embedding,
    seedCitations: params.seedCitations,
    ...(params.isLongDocument !== undefined ? { isLongDocument: params.isLongDocument } : {}),
    ...(pageCount !== undefined ? { pageCount } : {}),
    ...(params.docType ? { docType: params.docType } : {}),
    ...(typeof params.structureConfidence === 'number' && Number.isFinite(params.structureConfidence)
      ? { structureConfidence: params.structureConfidence }
      : {}),
    ...(params.outlinePreferred !== undefined ? { outlinePreferred: params.outlinePreferred } : {}),
    ...(selectedNodeIds.length > 0 ? { selectedNodeIds } : {}),
    ...(selectedSectionPathPrefix ? { selectedSectionPathPrefix } : {}),
    ...(lockedSectionTitle ? { lockedSectionTitle } : {}),
    ...(lockedSectionContent ? { lockedSectionContent } : {}),
    ...(lockedSectionPrefix ? { lockedSectionPrefix } : {}),
    ...(rewrittenQuery ? { rewrittenQuery } : {}),
    ...(typeof params.includeLongDocTools === 'boolean'
      ? { includeLongDocTools: params.includeLongDocTools }
      : {}),
  };
}
