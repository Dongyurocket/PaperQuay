import type { QaResearchSkill } from './qaResearchSkills.cjs';
export interface QaSystemOptions {
  responseLanguage?: string;
  additionalInstructions?: string;
  adaptiveRetrieval?: { enabled?: boolean };
}
export function buildMarkdownQaPrompt(options?: QaSystemOptions, skill?: QaResearchSkill | null): string;
export function buildHtmlVisualQaPrompt(options?: QaSystemOptions, skill?: QaResearchSkill | null): string;
export function buildAdaptiveQaRules(responseLanguage: string): string;
