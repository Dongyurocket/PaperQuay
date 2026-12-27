export const LONG_DOC_TOOL_NAMES: readonly string[];
export function getToolDefinitions(options?: {
  scopeMode?: string;
  includeNotes?: boolean;
  includeFigure?: boolean;
  includeGraph?: boolean;
  includeLongDocTools?: boolean;
  isLongDocument?: boolean;
  outlinePreferred?: boolean;
  pageCount?: number | null;
}): Array<Record<string, unknown>>;
export function isQaRetrievalToolName(name: string): boolean;
