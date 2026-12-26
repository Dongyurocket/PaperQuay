import type {
  ImportedPdfResult,
  ImportPdfMetadata,
  ImportPdfRequest,
  LiteraturePaper,
  UpdatePaperRequest,
} from '../types/library';
import type { MetadataLookupResult } from '../types/metadata';

export type CitationImportFormat = 'bibtex' | 'ris' | 'doi-list' | 'unknown';
export type CitationImportPreferredFormat = 'auto' | 'bibtex' | 'ris' | 'doi-list';

export interface ParsedCitationAuthor {
  name: string;
  givenName: string | null;
  familyName: string | null;
}

export interface ParsedCitationEntry {
  id: string;
  sourceFormat: 'bibtex' | 'ris' | 'doi-list';
  citationKey: string | null;
  itemType: string;
  title: string;
  titleZh: string | null;
  authors: ParsedCitationAuthor[];
  year: string | null;
  publication: string | null;
  publisher: string | null;
  institution: string | null;
  reportNumber: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  doi: string | null;
  url: string | null;
  isbn: string | null;
  issn: string | null;
  language: string | null;
  abstractText: string | null;
  keywords: string[];
  needsMetadataLookup: boolean;
}

export interface ParsedCitationImportResult {
  format: CitationImportFormat;
  entries: ParsedCitationEntry[];
  errors: string[];
}

export interface CitationLibraryMatchResult {
  entry: ParsedCitationEntry;
  status: 'matched' | 'new' | 'duplicate-in-batch';
  matchReason: 'doi' | 'title' | null;
  matchedPaper: LiteraturePaper | null;
  fillableFields: string[];
}

export interface EnrichmentUpdatePlan {
  request: UpdatePaperRequest;
  changedFields: string[];
}

export interface CitationImportBatchDeps {
  matches: CitationLibraryMatchResult[];
  selectedEntryIds: Set<string>;
  enrichMode: 'fill-missing' | 'overwrite';
  targetCategoryId?: string | null;
  attachedPdfPathsByEntryId?: Record<string, string>;
  updatePaper?: (request: UpdatePaperRequest) => Promise<LiteraturePaper>;
  assignPaperToCategory?: (request: { paperId: string; categoryId: string }) => Promise<unknown>;
  importPdfs?: (request: ImportPdfRequest) => Promise<ImportedPdfResult[]>;
  createMetadataOnlyPaper?: (entry: ParsedCitationEntry, targetCategoryId: string | null) => Promise<LiteraturePaper>;
}

export interface CitationImportBatchSummary {
  enrichedCount: number;
  unchangedCount: number;
  importedWithPdfCount: number;
  createdMetadataOnlyCount: number;
  queuedEntries: ParsedCitationEntry[];
  failures: Array<{ entryId: string; title: string; message: string }>;
}

export const OPEN_CITATION_IMPORT_MODAL_EVENT: 'paperquay:open-citation-import-modal';
export const PENDING_CITATION_IMPORTS_STORAGE_KEY: string;
export function normalizeDoiValue(value: unknown): string;
export function normalizeTitleForMatch(value: unknown): string;
export function parseAuthorRecord(raw: string): ParsedCitationAuthor | null;
export function detectCitationImportFormat(rawText: string): CitationImportFormat;
export function parseBibtexEntries(rawText: string): ParsedCitationImportResult;
export function parseRisEntries(rawText: string): ParsedCitationImportResult;
export function parseDoiList(rawText: string): ParsedCitationImportResult;
export function parseCitationImportText(
  rawText: string,
  preferredFormat?: CitationImportPreferredFormat,
): ParsedCitationImportResult;
export function matchImportedCitationsWithLibrary(
  entries: ParsedCitationEntry[],
  existingPapers: LiteraturePaper[],
): CitationLibraryMatchResult[];
export function buildEnrichmentUpdateRequest(
  existingPaper: LiteraturePaper,
  importedEntry: ParsedCitationEntry,
  mode?: 'fill-missing' | 'overwrite',
): EnrichmentUpdatePlan;
export function loadPendingCitationImports(): ParsedCitationEntry[];
export function savePendingCitationImports(entries: ParsedCitationEntry[]): void;
export function mergeResolvedMetadataIntoCitationEntry(
  entry: ParsedCitationEntry,
  metadata: Partial<MetadataLookupResult> & { isbn?: string | null },
): ParsedCitationEntry;
export function importMetadataFromCitationEntry(entry: ParsedCitationEntry): ImportPdfMetadata;
export function applyCitationImportBatch(
  deps: CitationImportBatchDeps,
): Promise<CitationImportBatchSummary>;
