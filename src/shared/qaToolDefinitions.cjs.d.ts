export function getToolDefinitions(options?: {
  scopeMode?: string; includeNotes?: boolean; includeFigure?: boolean; includeGraph?: boolean;
}): Array<Record<string, unknown>>;
export function isQaRetrievalToolName(name: string): boolean;
