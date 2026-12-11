import { aggregateLocatorState, computeLocatorState } from '../../shared/locatorState.cjs';
import type {
  DocumentChatCitation, DocumentChatQaContext, QaEvidenceAuditSummary, QaRetrievalMode,
} from '../../types/reader';

const sourceMarker = /\[(S|N|ANN)(\d+)\]/g;
const paperClaim = /论文实验|原文表明|作者测得|作者报告|论文证明|the paper (?:shows|reports|demonstrates)|authors? (?:measured|found|report)/i;
const quantitativeClaim = /\d+(?:\.\d+)?(?:\s*[%％])?|显著优于|证明了|必然|完全消除|始终|从不|significantly (?:better|outperform)|\b(?:proves?|always|never|guarantees?)\b/i;

function citationKey(citation: DocumentChatCitation): string {
  const label = citation.label.trim().replace(/^\[|\]$/g, '');
  return /^(?:S|N|ANN)\d+$/.test(label) ? label : `S${label}`;
}

export function auditQaAssistantResponse(input: {
  content: string;
  citations?: DocumentChatCitation[];
  qaContext?: DocumentChatQaContext;
  skillId?: string;
  retrievalMode?: QaRetrievalMode;
  recommendedRetrievalMode?: QaRetrievalMode;
}): QaEvidenceAuditSummary {
  const citations = input.citations ?? [];
  const byKey = new Map(citations.map((citation) => [citationKey(citation), citation]));
  const dangling = new Set<string>();
  const noteWarnings = new Set<string>();
  const content = input.content.replace(/```[\s\S]*?(?:```|$)/g, '');
  for (const match of content.matchAll(sourceMarker)) {
    const key = `${match[1]}${match[2]}`;
    const citation = byKey.get(key);
    if (!citation) {
      if (match[1] === 'S') dangling.add(`[${key}]`);
      continue;
    }
    if (citation.sourceType === 'note' || citation.sourceType === 'annotation' || /^(N|ANN)\d+$/.test(key)) {
      const start = Math.max(content.lastIndexOf('\n', match.index), content.lastIndexOf('。', match.index)) + 1;
      const end = content.indexOf('\n', match.index);
      const nearby = content.slice(Math.max(start, match.index - 160), end < 0 ? match.index + 160 : Math.min(end, match.index + 160));
      if (paperClaim.test(nearby)) noteWarnings.add(`[${key}]`);
    }
  }
  const strictMode = ['paper-card', 'forensic-audit', 'mece-synthesis'].includes(input.skillId ?? '');
  const unanchoredQuantCount = strictMode
    ? content.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+[.)]|\|)\s*)/).filter((paragraph) => {
      const body = paragraph.trim();
      const hasRegisteredAnchor = [...body.matchAll(/\[(S\d+)\]/g)].some((match) => byKey.has(match[1]));
      return body && !/^#{1,6}\s/.test(body) && quantitativeClaim.test(body) && !hasRegisteredAnchor;
    }).length : 0;
  const context = input.qaContext;
  const limited = !citations.length || context?.fallbackOnly || context?.summaryOnly ||
    context?.selectionWithoutPage || (context && context.origin !== 'local-rag');
  const states = citations.map((citation) => computeLocatorState(citation));
  // The shared aggregate selects the strongest state; aggregate only the weakest
  // class present so a single unlocated source cannot inherit another source's page.
  const weakest = states.includes('source-limited') ? 'source-limited'
    : states.includes('structure-grounded') ? 'structure-grounded' : 'page-grounded';
  const locatorState = limited ? 'source-limited'
    : aggregateLocatorState(states.filter((state) => state === weakest).map((locatorState) => ({ locatorState })));
  return {
    danglingCitations: [...dangling],
    noteAsPaperWarnings: [...noteWarnings],
    unanchoredQuantCount,
    locatorState,
    singleRoundFallback: input.recommendedRetrievalMode === 'adaptive' && input.retrievalMode === 'single',
  };
}

export function normalizeQaResearchCard(content: string): string {
  const raw = content.trim().replace(/^```(?:json)?\s*\n?|\n?```\s*$/g, '');
  try {
    const card: unknown = JSON.parse(raw);
    if (!card || typeof card !== 'object' || !('sections' in card) || !Array.isArray(card.sections) || card.sections.length !== 8) return content;
    const sections = card.sections as unknown[];
    if (!sections.every((section) => section && typeof section === 'object' &&
      'title' in section && typeof section.title === 'string' &&
      'content' in section && typeof section.content === 'string')) return content;
    return (sections as Array<{ title: string; content: string }>).map((section) => `## ${section.title}\n\n${section.content}`).join('\n\n');
  } catch {
    return content;
  }
}
