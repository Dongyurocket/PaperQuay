export const LONG_DOC_PAGE_THRESHOLD: 50;
export const LONG_DOC_CHUNK_THRESHOLD: 180;
export const LONG_DOC_TYPE_PAGE_THRESHOLD: 30;
export const OUTLINE_PREFERRED_PAGE_THRESHOLD: 25;
export const DEFAULT_MAX_LEAF_PAGES: 12;
export const DEFAULT_MAX_LEAF_TOKENS: 15000;
export const PDF_OUTLINE_MIN_CONFIDENCE: 0.55;
export const MINERU_HEADING_MIN_CONFIDENCE: 0.35;
export const SYNTHETIC_SEGMENT_PAGES: 12;

export type LongDocItemType = 'book' | 'thesis' | 'report';
export type LongDocType = 'paper' | 'thesis' | 'textbook' | 'report' | 'manual';
export type OutlineNodeRole = 'front_matter' | 'body' | 'appendix' | 'references' | 'index';
export type OutlineStructureSource = 'pdf_outline' | 'mineru_headings' | 'synthetic';

export const LONG_DOC_ITEM_TYPES: readonly LongDocItemType[];
export const DOC_TYPES: readonly LongDocType[];
export const NODE_ROLES: readonly OutlineNodeRole[];

export interface LongDocFlagsInput {
  pageCount?: number | null;
  totalChunkCount?: number | null;
  itemType?: string | null;
  docType?: string | null;
  longDocOverride?: boolean | number | null;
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
  mineruHeadings?: MineruHeadingInput[] | null;
  chunks?: OutlineChunkInput[] | null;
  pageCount?: number | null;
  itemType?: string | null;
  docType?: string | null;
  longDocOverride?: boolean | number | null;
  /** Used to recognize a standalone title root before independent body sections. */
  title?: string | null;
  /** A soft limit when the leaf has fewer than two occupied page bands. */
  maxLeafPages?: number;
  maxLeafTokens?: number;
}

export interface DocumentOutlineTreeResult {
  structureSource: OutlineStructureSource;
  structureConfidence: number;
  docType: LongDocType;
  pageCount: number;
  headingCount: number;
  totalChunkCount: number;
  isLongDocument: boolean;
  outlinePreferred: boolean;
  nodes: DocumentOutlineNode[];
  chunkNodeMap: Record<string, string>;
}

export function estimateOutlineTokens(text: unknown): number;
export function normalizeDocType(itemType: unknown, docType?: unknown): LongDocType;
export function evaluateLongDocumentFlags(input?: LongDocFlagsInput): LongDocFlagsResult;
export function classifySectionRole(
  title: unknown,
  pageStart?: number | null,
  totalPages?: number | null,
): OutlineNodeRole;
export function buildDocumentOutlineTree(
  input?: BuildDocumentOutlineTreeInput,
): DocumentOutlineTreeResult;
