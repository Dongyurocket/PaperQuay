export const PAGE_DECORATION_BLOCK_TYPES: readonly string[];
export function isPageDecorationBlockType(type: unknown): boolean;
export function normalizeDisplayTypography(text: string): string;
export function foldMathAlphanumerics(text: string): string;
export function normalizeTextForSearch(text: string): string;
export function dehyphenateLineBreaks(text: string): string;
export function sanitizeHeadingTextLite(text: string): string;
export function isCompoundHyphenPrefix(word: string): boolean;
export function joinHyphenatedBreak(left: string, right: string): string;
