import { invoke } from '../platform/electron/core';
import type { AttachmentChangePreviewRequest, LiteraturePaper } from '../types/library';

export type PdfIdentityStatus = 'consistent' | 'translation' | 'mismatch' | 'page-anomaly' | 'duplicate' | 'insufficient';
export type PdfQualityReason =
  | 'missing'
  | 'unknown-paper'
  | 'denied'
  | 'unreadable'
  | 'no-text'
  | 'too-large'
  | 'ambiguous'
  | 'changed'
  | 'collection';
export type PdfQualitySource = 'local' | 'zotero';
export type ExternalPdfSourceId = 'doi' | 'crossref' | 'core';
export type ExternalSourceErrorCode = 'permission-denied' | 'not-found' | 'service-error';

export interface PdfEvidence {
  field: string;
  page: number | null;
  expected: string;
  actual: string;
  conflict: boolean;
}
export interface PdfIdentity {
  paperId: string;
  attachmentId: string | null;
  status: PdfIdentityStatus;
  reason: PdfQualityReason | null;
  fileName: string;
  contentHash: string | null;
  pageCount: number | null;
  title: string | null;
  doi: string | null;
  evidence: PdfEvidence[];
}
export function normalizePdfVersion(version: string): string {
  const normalized = version.trim().toLowerCase();
  if (normalized === '预印本') return 'preprint';
  if (normalized === '录用稿') return 'accepted manuscript';
  return normalized;
}

export interface PdfCandidate extends PdfIdentity {
  sourcePath: string;
  source: PdfQualitySource;
  fileSize: number;
  version: string | null;
}
export interface ExternalPdfCandidate {
  source: ExternalPdfSourceId;
  versionDescription: string;
  publicUrl: string;
  fileSize: number | null;
  pageCount: number | null;
  evidence: PdfEvidence[];
  conflicts: string[];
  doi?: string | null;
  title?: string | null;
}
export interface ExternalSourceError {
  source: ExternalPdfSourceId;
  code: ExternalSourceErrorCode;
  statusCode: number | null;
  message: string;
}
export interface ExternalPdfCandidateRequest {
  paperId?: string;
  doi?: string | null;
  title?: string | null;
  sources: ExternalPdfSourceId[];
}
export interface ExternalPdfCandidateResult {
  candidates: ExternalPdfCandidate[];
  errors: ExternalSourceError[];
  queriedSources: ExternalPdfSourceId[];
  deduplicatedCount: number;
}
export interface PdfIdentityRequest {
  paperIds: string[];
  depth?: 'quick' | 'deep';
  cursor?: number;
  limit?: number;
}
export interface PdfCandidateRequest {
  paperId: string;
  directory: string;
  source?: PdfQualitySource;
  cursor?: number;
  limit?: number;
}
interface Page {
  total: number;
  nextCursor: number | null;
}
export function selectPdfSearchDirectory(title: string) {
  return invoke<string | null>('select_directory', { title, approveRead: true, approveWrite: false });
}
export function inspectPdfIdentity(request: PdfIdentityRequest) {
  return invoke<Page & { items: PdfIdentity[] }>('library_inspect_pdf_identity', { request });
}
export function findPdfCandidates(request: PdfCandidateRequest) {
  return invoke<Page & { candidates: PdfCandidate[]; warnings: string[]; directoryFingerprint?: string }>('library_find_pdf_candidates', { request });
}
export function queryExternalPdfCandidates(request: ExternalPdfCandidateRequest) {
  return invoke<ExternalPdfCandidateResult>('library_query_external_pdf_candidates', { request });
}
export function candidateChange(paper: LiteraturePaper, candidate: PdfCandidate): AttachmentChangePreviewRequest {
  if (paper.id !== candidate.paperId) throw new Error('PAPER_CONFLICT');
  const originals = paper.attachments.filter(item => item.kind === 'pdf');
  const primary = paper.primaryAttachmentId === undefined && originals.length === 1
    ? originals[0].id : paper.primaryAttachmentId;
  if ((!primary && originals.length) || (primary && !originals.some(item => item.id === primary))) {
    throw new Error('PRIMARY_ATTACHMENT_CONFLICT');
  }
  const common = { paperId: paper.id, sourcePath: candidate.sourcePath, importMode: 'copy', rebuild: false } as const;
  return primary
    ? { ...common, action: 'replace', attachmentId: primary, oldDisposition: 'version' }
    : { ...common, action: 'attach-original' };
}
