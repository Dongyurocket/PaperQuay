export interface AuthorAliasRecord {
  aliasKey: string;
  canonicalKey: string;
  canonicalName: string;
  canonicalOrcid: string | null;
}

export interface ResolvedAuthorIdentity {
  key: string;
  nameKey: string;
  displayName: string;
  orcid: string | null;
}

export interface NormalizedInstitutionIdentity {
  key: string;
  label: string;
  rorId: string | null;
}

export const COMMON_SURNAMES: ReadonlySet<string>;

export function safeNormalizeOrcid(value: unknown): string | null;
export function normalizeRorId(value: unknown): string | null;
export function normalizeAuthorKey(input: unknown): string;
export function buildAuthorAliasMap(
  aliases?: Array<Record<string, unknown>>,
): Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }>;
export function resolveAuthorIdentity(
  author: unknown,
  aliasMap?: Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }> | null,
): ResolvedAuthorIdentity;
export function normalizeInstitutionIdentity(
  affiliation: unknown,
  rorId?: unknown,
): NormalizedInstitutionIdentity | null;
export function classifyVariantTokens(tokensA: string[], tokensB: string[]): 'middle-name' | 'initial' | null;
export function findAuthorVariantCandidates(
  papers?: Array<{ id: string; authors?: Array<unknown> }>,
  aliasMap?: Map<string, { canonicalKey: string; canonicalName: string; canonicalOrcid: string | null }> | null,
  options?: { limit?: number },
): Array<Record<string, unknown>>;
