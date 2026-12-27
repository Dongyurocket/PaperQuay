export type QaResearchScope = 'current' | 'selected' | 'library';
export interface QaResearchSkillStarterPrompt {
  label: string;
  labelEn?: string;
  prompt: string;
  promptEn?: string;
}
export interface QaResearchSkillLongDocumentHints {
  preferOutlineFirst?: boolean;
  preferSectionRead?: boolean;
  preferChapterMapReduce?: boolean;
  preferFiguresAndTables?: boolean;
  outlineDefaultMaxDepth?: number;
}
export interface QaResearchSkill {
  id: string;
  command: string;
  label: string;
  labelEn: string;
  version: string;
  allowedScopes: QaResearchScope[];
  recommendedRetrievalMode: 'single' | 'adaptive';
  minLocatorLevel: 'page-grounded' | 'structure-grounded';
  noteExportPageKind: 'paper-card' | 'synthesis' | 'concept' | 'qa';
  outputMode?: 'structured-card' | 'markdown';
  cardSchemaId?: string;
  cloudPrivacyNotice?: boolean;
  retrievalHints?: { preferOutlineFirst?: boolean; preferFiguresAndTables?: boolean; preferAnnotations?: boolean };
  longDocumentHints?: QaResearchSkillLongDocumentHints;
  promptDelta: string;
  summary?: string;
  summaryEn?: string;
  inputPolicy?: 'optional' | 'required';
  inputPlaceholder?: string;
  inputPlaceholderEn?: string;
  defaultPrompt?: string;
  defaultPromptEn?: string;
  starterPrompts?: QaResearchSkillStarterPrompt[];
  slashCommand?: string;
  custom?: boolean;
}
export const QA_RESEARCH_SKILLS: QaResearchSkill[];
export function availableSkills(customSkills?: QaResearchSkill[]): QaResearchSkill[];
export function getQaResearchSkill(id?: string | null, customSkills?: QaResearchSkill[]): QaResearchSkill | null;
export function getSkillLongDocumentHints(skill?: QaResearchSkill | null): QaResearchSkillLongDocumentHints | null;
export function findQaResearchSkillBySlashCommand(input: string, customSkills?: QaResearchSkill[]): QaResearchSkill | null;
export function parseQaResearchSkillCommand(input: string, customSkills?: QaResearchSkill[]): { skill: QaResearchSkill | null; question: string };
export const BUILTIN_RESEARCH_COMMANDS: ReadonlySet<string>;
export const CUSTOM_COMMAND_PATTERN: RegExp;
export const MAX_CUSTOM_SKILLS: number;
export function normalizeCustomSkill(skill: unknown): QaResearchSkill;
export function validateCustomResearchSkill(
  skill: unknown,
  existingSkills?: QaResearchSkill[],
  quickTemplates?: Array<{ command?: string }>,
): { ok: boolean; valid: boolean; skill: QaResearchSkill | null; normalized: QaResearchSkill; errors: string[] };
export function validateCustomResearchSkillsList(
  list: unknown,
  quickTemplates?: Array<{ command?: string }>,
): { ok: boolean; valid: boolean; skills: QaResearchSkill[]; normalized: QaResearchSkill[]; errors: string[] };
export function parseCustomResearchSkillsImport(
  text: string,
  quickTemplates?: Array<{ command?: string }>,
): { ok: boolean; valid: boolean; skills: QaResearchSkill[]; normalized: QaResearchSkill[]; errors: string[]; format: string };
export function serializeCustomResearchSkillsExport(skills: QaResearchSkill[], format?: 'json' | 'yaml'): string;
