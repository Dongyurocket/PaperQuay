import { create } from 'zustand';

interface ReaderHoverStoreState {
  hoveredBlockByTab: Record<string, string | null>;
  setHoveredBlock: (tabId: string, blockId: string | null) => void;
  clearTabHover: (tabId: string) => void;
  getHoveredBlockId: (tabId: string) => string | null;
}

/**
 * Per-tab hovered block state stored outside React component trees.
 * Allows PdfPageOverlay and individual BlockItem leaves to subscribe with
 * exact boolean/per-tab selectors so pointer hover only re-renders the
 * previous and next hovered blocks instead of the entire reader tree.
 */
export const useReaderHoverStore = create<ReaderHoverStoreState>()((set, get) => ({
  hoveredBlockByTab: {},
  setHoveredBlock: (tabId, blockId) => {
    const normalizedBlockId = blockId ?? null;
    const current = get().hoveredBlockByTab[tabId] ?? null;
    if (current === normalizedBlockId) {
      return;
    }
    set((state) => ({
      hoveredBlockByTab: {
        ...state.hoveredBlockByTab,
        [tabId]: normalizedBlockId,
      },
    }));
  },
  clearTabHover: (tabId) => {
    if (!Object.prototype.hasOwnProperty.call(get().hoveredBlockByTab, tabId)) {
      return;
    }
    set((state) => {
      const next = { ...state.hoveredBlockByTab };
      delete next[tabId];
      return { hoveredBlockByTab: next };
    });
  },
  getHoveredBlockId: (tabId) => get().hoveredBlockByTab[tabId] ?? null,
}));

export function setHoveredBlock(tabId: string, blockId: string | null): void {
  useReaderHoverStore.getState().setHoveredBlock(tabId, blockId);
}

export function clearTabHover(tabId: string): void {
  useReaderHoverStore.getState().clearTabHover(tabId);
}

export function getHoveredBlockId(tabId: string): string | null {
  return useReaderHoverStore.getState().getHoveredBlockId(tabId);
}

export function useTabHoveredBlockId(tabId: string): string | null {
  return useReaderHoverStore((state) => state.hoveredBlockByTab[tabId] ?? null);
}

export function useIsTabBlockHovered(tabId: string, blockId: string): boolean {
  return useReaderHoverStore(
    (state) => Boolean(blockId) && (state.hoveredBlockByTab[tabId] ?? null) === blockId,
  );
}
