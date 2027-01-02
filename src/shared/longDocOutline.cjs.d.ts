export const LONG_DOC_PAGE_THRESHOLD: 50;
export const LONG_DOC_CHUNK_THRESHOLD: 180;
export const LONG_DOC_TYPE_PAGE_THRESHOLD: 30;
export const OUTLINE_PREFERRED_PAGE_THRESHOLD: 25;
export const DEFAULT_MAX_LEAF_PAGES: 12;
export const DEFAULT_MAX_LEAF_TOKENS: 15000;
export const PDF_OUTLINE_MIN_CONFIDENCE: 0.55;
export const MINERU_HEADING_MIN_CONFIDENCE: 0.35;
export const SYNTHETIC_SEGMENT_PAGES: 12;
export const MAX_OUTLINE_NODES: 5000;

export type LongDocItemType = 'book' | 'thesis' | 'report';
export type LongDocType = 'paper' | 'thesis' | 'textbook' | 'report' | 'manual';
export type OutlineNodeRole = 'front_matter' | 'body' | 'appendix' | 'references' | 'index';
export type OutlineNodeSubRole =
  | 'cover_copyright'
  | 'marketing_front'
  | 'formula_sheet'
  | 'preface_abstract'
  | 'toc_echo'
  | 'exercises'
  | 'standard_body';
export type OutlineStructureSource = 'pdf_outline' | 'mineru_headings' | 'synthetic';
export type OutlineStructureTier =
  | 'tier1_pdf_outline_full'
  | 'tier1_pdf_outline_skeleton'
  | 'tier2_printed_toc'
  | 'tier3_layout_headings'
  | 'tier5_synthetic';
export type PdfOutlineTrustLevel = 'FULL' | 'SKELETON' | 'IGNORE';

export const LONG_DOC_ITEM_TYPES: readonly LongDocItemType[];
export const DOC_TYPES: readonly LongDocType[];
export const NODE_ROLES: readonly OutlineNodeRole[];
export const NODE_SUB_ROLES: readonly OutlineNodeSubRole[];

export interface DocTypeEvidenceContext {
  title?: unknown;
  isbn?: unknown;
  publisher?: unknown;
  institution?: unknown;
  reportNumber?: unknown;
  pageCount?: number | null;
  chapterCount?: number | null;
}

export interface LongDocFlagsInput {
  pageCount?: number | null;
  totalChunkCount?: number | null;
  itemType?: string | null;
  docType?: string | null;
  longDocOverride?: boolean | number | null;
  title?: string | null;
  isbn?: string | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  chapterCount?: number | null;
}

export interface LongDocFlagsResult {
  isLongDocument: boolean;
  outlinePreferred: boolean;
  docType: LongDocType;
  reason: string;
}

export interface PdfOutlineEntryInput {
  title?: string | null;
  text?: string | null;
  level?: number | null;
  depth?: number | null;
  pageNumber?: number | null;
  pageIndex?: number | null;
  children?: PdfOutlineEntryInput[] | null;
  items?: PdfOutlineEntryInput[] | null;
}

export interface TocPageRange {
  startPage: number;
  endPage: number;
}

export interface PrintedTocEntryInput {
  title?: string | null;
  text?: string | null;
  depth?: number | null;
  level?: number | null;
  pageIndex?: number | null;
  pageNumber?: number | null;
  printedPage?: string | number | null;
  verified?: boolean;
}

export interface PrintedTocInputObject {
  entries?: PrintedTocEntryInput[];
  tocPageRanges?: TocPageRange[];
  verificationRate?: number | null;
  chapterContinuity?: number | null;
  maxGapRatio?: number | null;
  pageOffset?: number | null;
}

export interface MineruHeadingInput {
  title?: string | null;
  text?: string | null;
  textOverride?: string | null;
  level?: number | null;
  depth?: number | null;
  text_level?: number | null;
  pageNumber?: number | null;
  pageIndex?: number | null;
  chunkIndex?: number | null;
  blockId?: string | null;
  sectionId?: string | null;
  bbox?: [number, number, number, number] | null;
  lineHeight?: number | null;
  bboxHeight?: number | null;
  estimatedLines?: number | null;
}

export interface TableBboxInput {
  pageIndex: number;
  bbox: [number, number, number, number];
  blockId?: string;
}

export interface OutlineChunkInput {
  chunkId?: string;
  chunk_id?: string;
  chunkIndex?: number;
  chunk_index?: number;
  pageIndex?: number | null;
  page_index?: number | null;
  text?: string;
  sectionPath?: string[] | string | null;
  section_path?: string[] | string | null;
  tokenEstimate?: number | null;
}

export interface DocumentOutlineNode {
  nodeId: string;
  parentNodeId: string | null;
  depth: number;
  ordinal: number;
  title: string;
  sectionPath: string[];
  role: OutlineNodeRole;
  pageStart: number | null;
  pageEnd: number | null;
  chunkStart: number | null;
  chunkEnd: number | null;
  chunkCount: number;
  tokenEstimate: number;
}

export interface BuildDocumentOutlineTreeInput {
  pdfOutline?: PdfOutlineEntryInput[] | null;
  printedToc?: PrintedTocEntryInput[] | PrintedTocInputObject | null;
  tocPageRanges?: TocPageRange[] | null;
  mineruHeadings?: MineruHeadingInput[] | null;
  tableBboxes?: TableBboxInput[] | null;
  chunks?: OutlineChunkInput[] | null;
  pageCount?: number | null;
  itemType?: string | null;
  docType?: string | null;
  isbn?: string | null;
  publisher?: string | null;
  institution?: string | null;
  reportNumber?: string | null;
  longDocOverride?: boolean | number | null;
  /** Used to recognize a standalone title root before independent body sections. */
  title?: string | null;
  /** A soft limit when the leaf has fewer than two occupied page bands. */
  maxLeafPages?: number;
  maxLeafTokens?: number;
}

export interface DocumentOutlineDiagnostics {
  pdfOutlineTrust: PdfOutlineTrustLevel | null;
  pdfOutlineRejectionReason: string | null;
  winningTier: OutlineStructureTier;
  tier2QualityScore: number | null;
  tier2Eligible: boolean;
  tier3QualityScore: number | null;
  tocPageRanges: TocPageRange[];
}

export interface DocumentOutlineTreeResult {
  structureSource: OutlineStructureSource;
  structureConfidence: number;
  structureTier: OutlineStructureTier;
  docType: LongDocType;
  pageCount: number;
  headingCount: number;
  totalChunkCount: number;
  isLongDocument: boolean;
  outlinePreferred: boolean;
  nodes: DocumentOutlineNode[];
  chunkNodeMap: Record<string, string>;
  outlineDiagnostics: DocumentOutlineDiagnostics;
}

export interface PdfOutlineTrustResult {
  trust: PdfOutlineTrustLevel;
  rejectionReason: string | null;
  flatEntries: Array<{ title: string; depth: number; pageStart: number | null }>;
  metrics: {
    totalEntries: number;
    validEntries: number;
    rootCount: number;
    maxDepth: number;
    filePathRatio: number;
    scanCodeRatio: number;
    templateConvergenceRatio: number;
    uniqueTitleRatio: number;
    outOfOrderRate: number;
    maxTopLevelSpanRatio: number;
  };
}

export interface SectionSubRoleNodeInput {
  role?: string | null;
  title?: string | null;
  sectionPath?: string[] | string | null;
  pageStart?: number | null;
  pageEnd?: number | null;
  chunkCount?: number | null;
  tokenEstimate?: number | null;
}

export interface SectionSubRoleContext {
  firstBodyPage?: number | null;
  pageCount?: number | null;
  tocPageRanges?: TocPageRange[] | null;
}

export function estimateOutlineTokens(text: unknown): number;
export function inferDocTypeFromEvidence(context?: DocTypeEvidenceContext | null): LongDocType | null;
export function normalizeDocType(
  itemType: unknown,
  docType?: unknown,
  context?: DocTypeEvidenceContext | null,
): LongDocType;
export function evaluateLongDocumentFlags(input?: LongDocFlagsInput): LongDocFlagsResult;
export function classifySectionRole(
  title: unknown,
  pageStart?: number | null,
  totalPages?: number | null,
): OutlineNodeRole;
export function classifySectionSubRole(
  node: SectionSubRoleNodeInput,
  context?: SectionSubRoleContext | null,
): OutlineNodeSubRole;
export function extractPrintedPageNumber(
  text: unknown,
): { raw: string; kind: 'arabic' | 'roman'; value: number } | null;
export function filterRunningHeadersAndWatermarks<
  T extends { title: string; pageStart: number | null; bbox?: [number, number, number, number] | null },
>(items: T[], options?: { parityWindow?: number }): { kept: T[]; removedKeys: string[] };
export function evaluatePdfOutlineTrust(
  pdfOutline: unknown,
  pageCount?: number | null,
): PdfOutlineTrustResult;
export function scoreOutlineCandidate(
  entries: Array<{ title: string; depth: number; pageStart: number }>,
  resolvedPageCount: number,
  extra?: { verificationRate?: number | null },
): {
  qualityScore: number;
  confidence: number;
  chapterContinuity: number;
  maxGapRatio: number;
  verificationRate: number | null;
  topLevelCount: number;
  monotonicEntries: Array<{ title: string; depth: number; pageStart: number; chunkIndex?: number | null }>;
  meaningfulCount: number;
};
export function formatCompactTitleList(
  candidates: Array<Record<string, unknown>>,
  startIndexOffset?: number,
): string;
export function chunkTitlesForTier4Arbitration(
  candidates: Array<Record<string, unknown>>,
  options?: { threshold?: number; windowSize?: number; overlap?: number },
): {
  chunked: boolean;
  windows: Array<{
    windowIndex: number;
    startIdx: number;
    endIdx: number;
    overlapStartIdx: number | null;
    overlapEndIdx: number | null;
    items: Array<Record<string, unknown>>;
    compactText: string;
  }>;
};
export function mergeTier4WindowResults(
  windowOutputs: Array<Array<{ idx: number; level: number; keep?: boolean }>>,
  candidates: Array<Record<string, unknown>>,
): {
  entries: Array<{ idx: number; title: string; depth: number; pageStart: number | null }>;
  windowDeltas: number[];
  rejectedInvalidIndices: number;
};
export function verifyTier4TocEntries(
  arbitratedEntries: Array<{ idx: number; title?: string; depth: number; pageStart?: number | null }>,
  candidates: Array<Record<string, unknown>>,
  pageCount?: number | null,
): {
  ok: boolean;
  entries: Array<{ idx: number; title: string; depth: number; pageStart: number }>;
  verificationRate: number;
  inversionRate?: number;
  rejectedCount: number;
  reason: string | null;
};
export function buildDocumentOutlineTree(
  input?: BuildDocumentOutlineTreeInput,
): DocumentOutlineTreeResult;
