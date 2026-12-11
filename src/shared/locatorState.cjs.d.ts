export type LocatorState = 'page-grounded' | 'structure-grounded' | 'source-limited';
export function computeLocatorState(item?: {
  paperId?: unknown; pageNumber?: unknown; pageIndex?: unknown; blockId?: unknown;
  chunkId?: unknown; sectionTitle?: unknown; fallbackOnly?: unknown;
}): LocatorState;
export function aggregateLocatorState(items?: Array<Record<string, unknown>> | null): LocatorState;
