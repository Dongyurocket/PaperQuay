import { useMemo } from 'react';
import { create } from 'zustand';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatRenderMode,
  DocumentChatSession,
  ModelReasoningEffort,
  QaRetrievalMode,
  QaRetrievalStep,
  QaRetrievalTrace,
  SelectedQaChapterScope,
} from '../types/reader.ts';

type StateSetter<T> = (value: T | ((current: T) => T)) => void;

/**
 * QA state is sharded by reader tab. Every reader tab stays mounted while hidden,
 * so a single shared slice would leak drafts and in-flight answers across tabs.
 */
export interface ReaderQaTabState {
  /** Document whose history this slice was restored for; '' before the first restore. */
  workspaceId: string;
  qaSessions: DocumentChatSession[];
  /** 跨文献全局会话列表（SQLite scope_type = 'global'）。 */
  qaGlobalSessions: DocumentChatSession[];
  /** 通过跨会话搜索点开的来自其他文献的临时查看/续聊会话。 */
  qaExternalSession: DocumentChatSession | null;
  selectedQaSessionId: string;
  qaInput: string;
  /** Per-session composer drafts preserved when switching between sessions. */
  qaDraftsBySessionId: Record<string, string>;
  qaAttachments: DocumentChatAttachment[];
  selectedQaPresetId: string;
  qaRagEnabled: boolean;
  qaRetrievalMode: QaRetrievalMode | null;
  activeResearchSkillId: string | null;
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  qaRunningSessionIds: string[];
  qaError: string;
  retrievalTrace: QaRetrievalTrace | null;
  retrievalRound: number;
  retrievalMaxRounds: number;
  retrievalSteps: QaRetrievalStep[];
  retrievalCitations: DocumentChatCitation[];
  selectedChapters: SelectedQaChapterScope[];
}

export interface ReaderQaTabActions {
  setWorkspaceId: StateSetter<string>;
  setQaSessions: StateSetter<DocumentChatSession[]>;
  setQaGlobalSessions: StateSetter<DocumentChatSession[]>;
  setQaExternalSession: StateSetter<DocumentChatSession | null>;
  setSelectedQaSessionId: StateSetter<string>;
  setQaInput: StateSetter<string>;
  setQaDraftsBySessionId: StateSetter<Record<string, string>>;
  setQaAttachments: StateSetter<DocumentChatAttachment[]>;
  setSelectedQaPresetId: StateSetter<string>;
  setQaRagEnabled: StateSetter<boolean>;
  setQaRetrievalMode: StateSetter<QaRetrievalMode | null>;
  setActiveResearchSkillId: StateSetter<string | null>;
  setQaAnswerRenderMode: StateSetter<DocumentChatRenderMode>;
  setQaReasoningEffort: StateSetter<ModelReasoningEffort>;
  setQaRunningSessionIds: StateSetter<string[]>;
  setQaError: StateSetter<string>;
  setRetrievalTrace: StateSetter<QaRetrievalTrace | null>;
  setRetrievalRound: StateSetter<number>;
  setRetrievalMaxRounds: StateSetter<number>;
  setRetrievalSteps: StateSetter<QaRetrievalStep[]>;
  setRetrievalCitations: StateSetter<DocumentChatCitation[]>;
  setSelectedChapters: StateSetter<SelectedQaChapterScope[]>;
  addSelectedChapter: (chapter: SelectedQaChapterScope) => void;
  removeSelectedChapter: (nodeId: string) => void;
  clearSelectedChapters: () => void;
}

export type ReaderQaTab = ReaderQaTabState & ReaderQaTabActions;

function createDefaultTabState(): ReaderQaTabState {
  return {
    workspaceId: '',
    qaSessions: [],
    qaGlobalSessions: [],
    qaExternalSession: null,
    selectedQaSessionId: '',
    qaInput: '',
    qaDraftsBySessionId: {},
    qaAttachments: [],
    selectedQaPresetId: '',
    qaRagEnabled: true,
    qaRetrievalMode: null,
    activeResearchSkillId: null,
    qaAnswerRenderMode: 'markdown',
    qaReasoningEffort: 'auto',
    qaRunningSessionIds: [],
    qaError: '',
    retrievalTrace: null,
    retrievalRound: 0,
    retrievalMaxRounds: 0,
    retrievalSteps: [],
    retrievalCitations: [],
    selectedChapters: [],
  };
}

const DEFAULT_TAB_STATE = createDefaultTabState();

function resolveStateValue<T>(value: T | ((current: T) => T), current: T): T {
  return typeof value === 'function'
    ? (value as (current: T) => T)(current)
    : value;
}

interface ReaderQaStoreState {
  tabs: Record<string, ReaderQaTabState>;
  setTabField: <K extends keyof ReaderQaTabState>(
    tabId: string,
    field: K,
    value: ReaderQaTabState[K] | ((current: ReaderQaTabState[K]) => ReaderQaTabState[K]),
  ) => void;
  /** Updates a field only when the tab slice still exists; never resurrects a closed tab. */
  updateExistingTabField: <K extends keyof ReaderQaTabState>(
    tabId: string,
    field: K,
    value: ReaderQaTabState[K] | ((current: ReaderQaTabState[K]) => ReaderQaTabState[K]),
  ) => void;
  removeTab: (tabId: string) => void;
}

export const useReaderQaStore = create<ReaderQaStoreState>()((set) => ({
  tabs: {},
  setTabField: (tabId, field, value) => set((state) => {
    const current = state.tabs[tabId] ?? createDefaultTabState();
    const nextValue = resolveStateValue(value, current[field]);
    if (state.tabs[tabId] && Object.is(nextValue, current[field])) return state;
    const nextTab = { ...current } as ReaderQaTabState;
    (nextTab as Record<keyof ReaderQaTabState, ReaderQaTabState[keyof ReaderQaTabState]>)[field] = nextValue;
    return { tabs: { ...state.tabs, [tabId]: nextTab } };
  }),
  updateExistingTabField: (tabId, field, value) => set((state) => {
    if (!Object.prototype.hasOwnProperty.call(state.tabs, tabId)) return state;
    const current = state.tabs[tabId];
    const nextValue = resolveStateValue(value, current[field]);
    if (Object.is(nextValue, current[field])) return state;
    const nextTab = { ...current } as ReaderQaTabState;
    (nextTab as Record<keyof ReaderQaTabState, ReaderQaTabState[keyof ReaderQaTabState]>)[field] = nextValue;
    return { tabs: { ...state.tabs, [tabId]: nextTab } };
  }),
  removeTab: (tabId) => set((state) => {
    if (!Object.prototype.hasOwnProperty.call(state.tabs, tabId)) return state;
    const tabs = { ...state.tabs };
    delete tabs[tabId];
    return { tabs };
  }),
}));

export function createReaderQaTabActions(tabId: string): ReaderQaTabActions {
  const setField = useReaderQaStore.getState().setTabField;
  return {
    setWorkspaceId: (value) => setField(tabId, 'workspaceId', value),
    setQaSessions: (value) => setField(tabId, 'qaSessions', value),
    setQaGlobalSessions: (value) => setField(tabId, 'qaGlobalSessions', value),
    setQaExternalSession: (value) => setField(tabId, 'qaExternalSession', value),
    setSelectedQaSessionId: (value) => setField(tabId, 'selectedQaSessionId', value),
    setQaInput: (value) => setField(tabId, 'qaInput', value),
    setQaDraftsBySessionId: (value) => setField(tabId, 'qaDraftsBySessionId', value),
    setQaAttachments: (value) => setField(tabId, 'qaAttachments', value),
    setSelectedQaPresetId: (value) => setField(tabId, 'selectedQaPresetId', value),
    setQaRagEnabled: (value) => setField(tabId, 'qaRagEnabled', value),
    setQaRetrievalMode: (value) => setField(tabId, 'qaRetrievalMode', value),
    setActiveResearchSkillId: (value) => setField(tabId, 'activeResearchSkillId', value),
    setQaAnswerRenderMode: (value) => setField(tabId, 'qaAnswerRenderMode', value),
    setQaReasoningEffort: (value) => setField(tabId, 'qaReasoningEffort', value),
    setQaRunningSessionIds: (value) => setField(tabId, 'qaRunningSessionIds', value),
    setQaError: (value) => setField(tabId, 'qaError', value),
    setRetrievalTrace: (value) => setField(tabId, 'retrievalTrace', value),
    setRetrievalRound: (value) => setField(tabId, 'retrievalRound', value),
    setRetrievalMaxRounds: (value) => setField(tabId, 'retrievalMaxRounds', value),
    setRetrievalSteps: (value) => setField(tabId, 'retrievalSteps', value),
    setRetrievalCitations: (value) => setField(tabId, 'retrievalCitations', value),
    setSelectedChapters: (value) => setField(tabId, 'selectedChapters', value),
    addSelectedChapter: (chapter) =>
      setField(tabId, 'selectedChapters', (current) => {
        const nodeId = chapter?.nodeId?.trim();
        if (!nodeId) return current;
        const normalized: SelectedQaChapterScope = { ...chapter, nodeId };
        const existingIndex = current.findIndex((item) => item.nodeId === nodeId);
        if (existingIndex >= 0) {
          const next = [...current];
          next[existingIndex] = { ...next[existingIndex], ...normalized };
          return next;
        }
        return [...current, normalized];
      }),
    removeSelectedChapter: (nodeId) =>
      setField(tabId, 'selectedChapters', (current) => {
        const target = nodeId.trim();
        if (!target) return current;
        const next = current.filter((item) => item.nodeId !== target);
        return next.length === current.length ? current : next;
      }),
    clearSelectedChapters: () =>
      setField(tabId, 'selectedChapters', (current) => (current.length === 0 ? current : [])),
  };
}

/** Reads a tab slice without subscribing; used to survive tab remounts. */
export function getReaderQaTabSnapshot(tabId: string): ReaderQaTabState | undefined {
  return useReaderQaStore.getState().tabs[tabId];
}

/** Returns whether a tab slice is still registered (false after removeReaderQaTab). */
export function hasReaderQaTab(tabId: string): boolean {
  return Object.prototype.hasOwnProperty.call(useReaderQaStore.getState().tabs, tabId);
}

/** Returns this tab's QA slice plus setters bound to the same tab. */
export function useReaderQaTab(tabId: string): ReaderQaTab {
  const tab = useReaderQaStore((state) => state.tabs[tabId]);
  const actions = useMemo(() => createReaderQaTabActions(tabId), [tabId]);
  return { ...(tab ?? DEFAULT_TAB_STATE), ...actions };
}

const qaAbortControllersByTab = new Map<string, Map<string, AbortController>>();

/**
 * Abort controllers live outside the component so an answer that outlives a
 * hidden (unmounted) reader tab can still be stopped from that tab later.
 */
export function getReaderQaAbortControllers(tabId: string): Map<string, AbortController> {
  let controllers = qaAbortControllersByTab.get(tabId);
  if (!controllers) {
    controllers = new Map<string, AbortController>();
    qaAbortControllersByTab.set(tabId, controllers);
  }
  return controllers;
}

/** Drops a closed tab's slice and aborts only that tab's in-flight answers. */
export function removeReaderQaTab(tabId: string): void {
  const controllers = qaAbortControllersByTab.get(tabId);
  if (controllers) {
    for (const controller of controllers.values()) controller.abort();
    qaAbortControllersByTab.delete(tabId);
  }
  useReaderQaStore.getState().removeTab(tabId);
}
