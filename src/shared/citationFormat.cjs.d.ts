export type CitationFormat =
  | 'gbt7714'
  | 'apa7'
  | 'ieee'
  | 'bibtex'
  | 'ris'
  | 'csl-json'
  | 'latex-cite';

export type BibDialect = 'bibtex' | 'biblatex';

export interface CitationAuthorLike {
  name?: string | null;
  givenName?: string | null;
  familyName?: string | null;
}

export interface CitationPaperLike {
  id?: string | null;
  title?: string | null;
  titleZh?: string | null;
  year?: string | null;
  publication?: string | null;
  doi?: string | null;
  url?: string | null;
  abstractText?: string | null;
  itemType?: string | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  isbn?: string | null;
  issn?: string | null;
  language?: string | null;
  citationKey?: string | null;
  keywords?: string[] | null;
  authors?: CitationAuthorLike[] | null;
}

export interface BibtexExportOptions {
  dialect?: BibDialect;
  includeAbstract?: boolean;
  includeKeywords?: boolean;
  citationKey?: string;
}

export interface CitationFormatOptions extends BibtexExportOptions {
  numbered?: boolean;
  command?: string;
}

export interface FormattedCitationsResult {
  format: CitationFormat;
  count: number;
  text: string;
  entries?: Array<Record<string, unknown>>;
  keys: string[];
}

export const CITATION_FORMATS: readonly CitationFormat[];

export function normalizeCitationFormat(value: unknown): CitationFormat;
export function isSupportedCitationFormat(value: unknown): value is CitationFormat;
export function escapeBibtexValue(value: string): string;
export function buildCitationKey(paper: CitationPaperLike, usedKeys?: Set<string>): string;
export function resolveCitationKey(
  paper: CitationPaperLike,
  options?: { citationKey?: string },
  usedKeys?: Set<string>,
): string;
export function resolvePaperCitationKeys(papers: CitationPaperLike[]): string[];
export function inferBibtexEntryType(paper: CitationPaperLike): string;
export function paperToBibtexEntry(
  paper: CitationPaperLike,
  options?: BibtexExportOptions,
  usedKeys?: Set<string>,
): string;
export function formatBibtex(papers: CitationPaperLike[], options?: BibtexExportOptions): string;
export function formatRis(
  papers: CitationPaperLike[],
  options?: { includeAbstract?: boolean; includeKeywords?: boolean },
): string;
export function formatCslJson(
  papers: CitationPaperLike[],
  options?: { includeAbstract?: boolean; includeKeywords?: boolean },
): Array<Record<string, unknown>>;
export function formatCslJsonText(
  papers: CitationPaperLike[],
  options?: { includeAbstract?: boolean; includeKeywords?: boolean },
): string;
export function formatGbt7714Entry(paper: CitationPaperLike | undefined, fallbackLabel?: string): string;
export function formatGbt7714(papers: CitationPaperLike[], options?: { numbered?: boolean }): string;
export function formatApa7Entry(paper: CitationPaperLike | undefined, fallbackLabel?: string): string;
export function formatApa7(papers: CitationPaperLike[], options?: { numbered?: boolean }): string;
export function formatIeeeEntry(paper: CitationPaperLike | undefined, fallbackLabel?: string): string;
export function formatIeee(papers: CitationPaperLike[], options?: { numbered?: boolean }): string;
export function formatLatexCite(papers: CitationPaperLike[], options?: { command?: string }): string;
export function formatCitations(
  papers: CitationPaperLike[],
  format?: string,
  options?: CitationFormatOptions,
): FormattedCitationsResult;
