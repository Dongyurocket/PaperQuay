import type { MineruBlockBase, MineruPage, PositionedMineruBlock } from '../types/reader';
export const PDFJS_REPAIR_PATCH_FILENAME: 'pdfjs_repair_patch.json';
export const PDFJS_REPAIR_PATCH_SCHEMA_VERSION: 1;
export function mathAlphanumericToLatex(cluster: string, options?: { inlineWrap?: boolean }): string;
export function normalizePdfJsTextItems(items: unknown[], viewportTransform: number[], pageWidth: number, pageHeight: number): Array<{ str: string; x0: number; y0: number; x1: number; y1: number; hasEOL: boolean }>;
export function repairPageBlocksWithPdfItems(blocks: MineruBlockBase[], pdfItems: Array<{ str: string; x0: number; y0: number; x1: number; y1: number; hasEOL?: boolean }>, options?: { includeDecorations?: boolean; pageIndex?: number; pageSize?: [number, number] }): { blocks: Record<string, { origHash: string; spans: Record<string, string> }>; stats: { totalSlots: number; recoveredSlots: number; unrecoveredSlots: number; splitWordsFixed: number; fDropFixed: number } };
export function computeRepairBlockOrigHash(block: PositionedMineruBlock): string;
export function repairCoRepairText(text: string, pdfText: string): {
  text: string;
  edits: Array<{ start: number; end: number; replacement: string; kind: 'split' | 'fdrop' }>;
  splitWordsFixed: number;
  fDropFixed: number;
};
export function applyPdfjsRepairPatchToPages(pages: MineruPage[], patchJson: unknown): MineruPage[];
export function applyPdfjsRepairPatchToBlocks(blocks: PositionedMineruBlock[], patchJson: unknown, options?: { pageIndex?: number }): PositionedMineruBlock[];
export function getUnpatchedMineruBlockContent(content: unknown): unknown;
