export const CJK_FTS_NORM_VERSION: 'v3-dual-bigram-edge-1';

export type XrefKind = 'equation' | 'table' | 'figure' | 'section';

export const XREF_KINDS: readonly XrefKind[];

export interface FtsNormalizeOptions {
  normalizeText?: (value: string) => string;
}

export interface XrefDefinition {
  kind: XrefKind;
  label: string;
  explicit?: boolean;
}

export interface XrefMention {
  kind: XrefKind;
  label: string;
}

export function stripFtsMetadataHeader(value: unknown): string;
export function extractSectionFromMetadataHeader(value: unknown): string;
export function tokenizeCjkBigramEdge(text: unknown): string;
export function normalizeBodyForFts(text: unknown, options?: FtsNormalizeOptions): string;
export function parseSectionPathSegments(sectionPath: unknown): string[];
export function normalizeSectionPathForFts(sectionPath: unknown, options?: FtsNormalizeOptions): string;
export function buildBigramEdgeFtsQueryTokens(term: unknown): string[];
export function formatBigramEdgeFtsPhrase(term: unknown): string;
export function normalizeXrefLabel(rawLabel: unknown): string;
export function extractXrefDefinitions(
  text: unknown,
  options?: { sectionPath?: unknown },
): XrefDefinition[];
export function extractXrefMentions(text: unknown): XrefMention[];
