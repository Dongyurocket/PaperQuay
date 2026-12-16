import { create } from 'zustand';
import type { AssistantSidebarCoreProps } from '../features/reader/AssistantSidebar';

interface ReaderQaBridgeStoreState {
  bridges: Record<string, AssistantSidebarCoreProps>;
  setTabBridge: (tabId: string, props: AssistantSidebarCoreProps) => void;
  removeTabBridge: (tabId: string) => void;
}

/**
 * High-frequency per-tab assistant sidebar props (e.g., QA input keystrokes,
 * streaming deltas). Stored outside Reader.tsx React state so sidebar updates
 * only re-render the subscribed sidebar leaf, not Reader, LiteratureLibraryView,
 * or sibling DocumentReaderTab trees.
 */
export const useReaderQaBridgeStore = create<ReaderQaBridgeStoreState>()((set) => ({
  bridges: {},
  setTabBridge: (tabId, props) => set((state) => {
    if (state.bridges[tabId] === props) return state;
    return {
      bridges: {
        ...state.bridges,
        [tabId]: props,
      },
    };
  }),
  removeTabBridge: (tabId) => set((state) => {
    if (!Object.prototype.hasOwnProperty.call(state.bridges, tabId)) return state;
    const bridges = { ...state.bridges };
    delete bridges[tabId];
    return { bridges };
  }),
}));

export function removeReaderQaBridge(tabId: string): void {
  useReaderQaBridgeStore.getState().removeTabBridge(tabId);
}
