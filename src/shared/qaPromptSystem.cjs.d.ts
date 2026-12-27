import type { QaResearchSkill } from './qaResearchSkills.cjs';
export interface QaLongDocumentPromptOptions {
  pageCount?: number | null;
  docType?: string | null;
  isLongDocument?: boolean;
  outlinePreferred?: boolean;
  structureConfidence?: number | null;
  selectedNodeIds?: string[];
  selectedSectionPathPrefix?: string | null;
  lockedSectionPrefix?: string | null;
}
export interface QaSystemOptions extends QaLongDocumentPromptOptions {
  responseLanguage?: string;
  additionalInstructions?: string;
  adaptiveRetrieval?: QaLongDocumentPromptOptions & { enabled?: boolean };
}
export function buildMarkdownQaPrompt(options?: QaSystemOptions, skill?: QaResearchSkill | null): string;
export function buildHtmlVisualQaPrompt(options?: QaSystemOptions, skill?: QaResearchSkill | null): string;
export function buildAdaptiveQaRules(responseLanguage: string, options?: QaSystemOptions): string;
export function buildLongDocumentPromptGuidance(options?: QaSystemOptions, skill?: QaResearchSkill | null): string;
