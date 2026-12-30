import { create } from 'zustand';

export type AppTabType = 'library' | 'reader' | 'notes' | 'note' | 'graph';

export interface BaseAppTab {
  id: string;
  type: AppTabType;
  title: string;
}

export interface LibraryTab extends BaseAppTab {
  id: 'home';
  type: 'library';
}

export interface ReaderTab extends BaseAppTab {
  type: 'reader';
  documentId: string;
}

export interface NotesTab extends BaseAppTab {
  id: 'notes';
  type: 'notes';
}

export interface GraphTab extends BaseAppTab {
  id: 'graph';
  type: 'graph';
}

export interface NoteTab extends BaseAppTab {
  type: 'note';
  noteId: string;
  externalUpdate?: boolean;
}

export type AppTab = LibraryTab | ReaderTab | NotesTab | NoteTab | GraphTab;

interface TabsState {
  tabs: AppTab[];
  activeTabId: string;
  openTab: (documentId: string, title: string) => string;
  openNotesTab: () => string;
  openGraphTab: () => string;
  openNoteTab: (noteId: string, title: string) => string;
  updateReaderTabTitle: (documentId: string, title: string) => void;
  closeReaderTabsByDocumentIds: (documentIds: readonly string[]) => void;
  updateNoteTabTitle: (noteId: string, title: string) => void;
  setNoteTabExternalUpdate: (noteId: string, externalUpdate: boolean) => void;
  reorderTab: (sourceTabId: string, targetTabId: string, position: 'before' | 'after') => void;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  setHomeTabTitle: (title: string) => void;
}

export const HOME_TAB_ID = 'home';
export const NOTES_TAB_ID = 'notes';
export const GRAPH_TAB_ID = 'graph';

export function getHomeTabTitle(locale: 'zh-CN' | 'en-US') {
  return locale === 'en-US' ? 'My Library' : '我的文库';
}

function createHomeTab(title = getHomeTabTitle('zh-CN')): LibraryTab {
  return {
    id: HOME_TAB_ID,
    type: 'library',
    title,
  };
}

function createReaderTabId(documentId: string): string {
  return `reader:${documentId}`;
}

function createNoteTabId(noteId: string): string {
  return `note:${noteId}`;
}

function createNotesTab(): NotesTab {
  return {
    id: NOTES_TAB_ID,
    type: 'notes',
    title: '笔记',
  };
}

function createGraphTab(): GraphTab {
  return {
    id: GRAPH_TAB_ID,
    type: 'graph',
    title: '知识图谱',
  };
}

export const useTabsStore = create<TabsState>()((set, get) => ({
  tabs: [createHomeTab()],
  activeTabId: HOME_TAB_ID,
  openTab: (documentId, title) => {
    const nextTabId = createReaderTabId(documentId);
    const existingTab = get().tabs.find((tab) => tab.id === nextTabId);

    if (existingTab) {
      set({ activeTabId: existingTab.id });
      return existingTab.id;
    }

    const nextTab: ReaderTab = {
      id: nextTabId,
      type: 'reader',
      title,
      documentId,
    };

    set((state) => ({
      tabs: [...state.tabs, nextTab],
      activeTabId: nextTab.id,
    }));

    return nextTab.id;
  },
  openNotesTab: () => {
    const existingTab = get().tabs.find((tab) => tab.id === NOTES_TAB_ID);

    if (existingTab) {
      set({ activeTabId: existingTab.id });
      return existingTab.id;
    }

    const nextTab = createNotesTab();

    set((state) => ({
      tabs: [...state.tabs, nextTab],
      activeTabId: nextTab.id,
    }));

    return nextTab.id;
  },
  openGraphTab: () => {
    const existingTab = get().tabs.find((tab) => tab.id === GRAPH_TAB_ID);

    if (existingTab) {
      set({ activeTabId: existingTab.id });
      return existingTab.id;
    }

    const nextTab = createGraphTab();

    set((state) => ({
      tabs: [...state.tabs, nextTab],
      activeTabId: nextTab.id,
    }));

    return nextTab.id;
  },
  openNoteTab: (noteId, title) => {
    const nextTabId = createNoteTabId(noteId);
    const normalizedTitle = title.trim();
    const existingTab = get().tabs.find((tab) => tab.id === nextTabId);

    if (existingTab) {
      set((state) => ({
        tabs: state.tabs.map((tab) =>
          tab.id === nextTabId ? { ...tab, title: normalizedTitle } : tab,
        ),
        activeTabId: existingTab.id,
      }));
      return existingTab.id;
    }

    const nextTab: NoteTab = {
      id: nextTabId,
      type: 'note',
      title: normalizedTitle,
      noteId,
    };

    set((state) => ({
      tabs: [...state.tabs, nextTab],
      activeTabId: nextTab.id,
    }));

    return nextTab.id;
  },
  updateReaderTabTitle: (documentId, title) => {
    const normalizedDocumentId = documentId.trim();
    const normalizedTitle = title.trim();
    if (!normalizedDocumentId || !normalizedTitle) {
      return;
    }
    const tabId = createReaderTabId(normalizedDocumentId);

    set((state) => {
      const target = state.tabs.find((tab) => tab.id === tabId && tab.type === 'reader');
      if (!target || target.title === normalizedTitle) {
        return state;
      }
      return {
        tabs: state.tabs.map((tab) =>
          tab.id === tabId && tab.type === 'reader' ? { ...tab, title: normalizedTitle } : tab,
        ),
      };
    });
  },
  closeReaderTabsByDocumentIds: (documentIds) => {
    const targetIds = new Set<string>();
    for (const rawId of documentIds) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim();
      if (!trimmed) continue;
      targetIds.add(createReaderTabId(trimmed));
      if (!trimmed.startsWith('native-library:')) {
        targetIds.add(createReaderTabId(`native-library:${trimmed}`));
      }
    }
    if (targetIds.size === 0) {
      return;
    }

    const { tabs, activeTabId } = get();
    const firstClosedIndex = tabs.findIndex(
      (tab) => tab.type === 'reader' && targetIds.has(tab.id),
    );
    if (firstClosedIndex === -1) {
      return;
    }

    const nextTabs = tabs.filter((tab) => !(tab.type === 'reader' && targetIds.has(tab.id)));
    const ensuredTabs = nextTabs.length > 0 ? nextTabs : [createHomeTab()];
    const activeStillExists = ensuredTabs.some((tab) => tab.id === activeTabId);
    const fallbackTab =
      ensuredTabs[Math.min(Math.max(firstClosedIndex - 1, 0), ensuredTabs.length - 1)] ??
      ensuredTabs.find((tab) => tab.id === HOME_TAB_ID) ??
      ensuredTabs[0];

    set({
      tabs: ensuredTabs,
      activeTabId: activeStillExists ? activeTabId : fallbackTab.id,
    });
  },
  updateNoteTabTitle: (noteId, title) => {
    const tabId = createNoteTabId(noteId);
    const normalizedTitle = title.trim();

    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId && tab.type === 'note' && tab.title !== normalizedTitle
          ? { ...tab, title: normalizedTitle }
          : tab,
      ),
    }));
  },
  setNoteTabExternalUpdate: (noteId, externalUpdate) => {
    const tabId = createNoteTabId(noteId);

    set((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.id === tabId && tab.type === 'note' && Boolean(tab.externalUpdate) !== externalUpdate
          ? { ...tab, externalUpdate }
          : tab,
      ),
    }));
  },
  reorderTab: (sourceTabId, targetTabId, position) => {
    if (sourceTabId === targetTabId) {
      return;
    }

    set((state) => {
      const sourceIndex = state.tabs.findIndex((tab) => tab.id === sourceTabId);
      const targetIndex = state.tabs.findIndex((tab) => tab.id === targetTabId);

      if (sourceIndex === -1 || targetIndex === -1) {
        return state;
      }

      const sourceTab = state.tabs[sourceIndex];
      const nextTabs = state.tabs.filter((tab) => tab.id !== sourceTabId);
      const nextTargetIndex = nextTabs.findIndex((tab) => tab.id === targetTabId);

      if (nextTargetIndex === -1) {
        return state;
      }

      const insertIndex = position === 'after' ? nextTargetIndex + 1 : nextTargetIndex;
      nextTabs.splice(insertIndex, 0, sourceTab);

      return {
        tabs: nextTabs,
      };
    });
  },
  closeTab: (tabId) => {
    if (tabId === HOME_TAB_ID) {
      return;
    }

    const { tabs, activeTabId } = get();
    const closingIndex = tabs.findIndex((tab) => tab.id === tabId);

    if (closingIndex === -1) {
      return;
    }

    const nextTabs = tabs.filter((tab) => tab.id !== tabId);
    const fallbackTab = nextTabs[Math.max(closingIndex - 1, 0)] ?? createHomeTab();

    set({
      tabs: nextTabs.length > 0 ? nextTabs : [createHomeTab()],
      activeTabId: activeTabId === tabId ? fallbackTab.id : activeTabId,
    });
  },
  setActiveTab: (tabId) => {
    if (!get().tabs.some((tab) => tab.id === tabId)) {
      return;
    }

    set({ activeTabId: tabId });
  },
  setHomeTabTitle: (title) => {
    set((state) => {
      const homeTab = state.tabs.find((tab) => tab.id === HOME_TAB_ID && tab.type === 'library');

      if (homeTab?.title === title) {
        return state;
      }

      return {
        tabs: state.tabs.map((tab) =>
          tab.id === HOME_TAB_ID && tab.type === 'library' ? { ...tab, title } : tab,
        ),
      };
    });
  },
}));
