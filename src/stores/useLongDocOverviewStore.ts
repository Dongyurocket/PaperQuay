import { create } from 'zustand';
import {
  generateRagDocumentOverview,
  listenRagOverviewProgress,
  pauseRagDocumentOverview,
  type GenerateRagDocumentOverviewOptions,
  type PauseRagDocumentOverviewOptions,
  type RagDocumentOverviewPayloadV2,
  type RagOverviewSynthesisMode,
} from '../services/desktop';
import type { RagOverviewProgressEvent } from '../types/reader';

export interface LongDocOverviewDocRuntimeState {
  running: boolean;
  pausing: boolean;
  requestId: string | null;
  synthesisMode: RagOverviewSynthesisMode | null;
  targetChapterIds: string[];
  progress: RagOverviewProgressEvent | null;
  error: string;
  lastUpdatedAt: number;
  overviewData: RagDocumentOverviewPayloadV2 | null;
  sourceType?: string;
}

export interface LongDocOverviewDocMeta {
  itemType?: string | null;
  summaryModelPresetId?: string | null;
}

export interface StartOverviewGenerationParams {
  documentKey: string;
  requestId: string;
  sourceType?: string;
  synthesisMode?: RagOverviewSynthesisMode;
  targetChapterIds?: string[];
  request: GenerateRagDocumentOverviewOptions;
  generateFn?: (
    options: GenerateRagDocumentOverviewOptions,
  ) => Promise<RagDocumentOverviewPayloadV2>;
  listenProgressFn?: typeof listenRagOverviewProgress;
  formatError?: (err: unknown) => string;
}

export interface PauseOverviewGenerationParams {
  documentKey: string;
  sourceType?: string;
  pauseFn?:
    | ((request: PauseRagDocumentOverviewOptions) => Promise<{ paused: boolean; requestId?: string }>)
    | ((requestId: string) => Promise<{ paused: boolean; requestId?: string }>);
  formatError?: (err: unknown) => string;
}

function createEmptyDocState(): LongDocOverviewDocRuntimeState {
  return {
    running: false,
    pausing: false,
    requestId: null,
    synthesisMode: null,
    targetChapterIds: [],
    progress: null,
    error: '',
    lastUpdatedAt: 0,
    overviewData: null,
    sourceType: undefined,
  };
}

export const EMPTY_LONG_DOC_OVERVIEW_STATE: LongDocOverviewDocRuntimeState = Object.freeze(
  createEmptyDocState(),
);

// Track which documents currently have an awaited local generate promise in flight,
// plus the single global progress subscription (lazy singleton, survives tab & paper switches).
const activeLocalPromises = new Map<string, string>();
const settledRequestIds = new Set<string>();
const MAX_SETTLED_REQUEST_IDS = 200;

function markRequestSettled(requestId: string | null | undefined): void {
  const clean = typeof requestId === 'string' ? requestId.trim() : '';
  if (!clean) return;
  if (settledRequestIds.size >= MAX_SETTLED_REQUEST_IDS) {
    const oldest = settledRequestIds.values().next().value;
    if (oldest !== undefined) settledRequestIds.delete(oldest);
  }
  settledRequestIds.add(clean);
}

let globalProgressListenerAttached = false;
let globalProgressListenerPromise: Promise<void> | null = null;
let globalProgressUnlisten: (() => void) | null = null;

interface LongDocOverviewStoreState {
  docs: Record<string, LongDocOverviewDocRuntimeState>;
  docMetaByKey: Record<string, LongDocOverviewDocMeta>;
  setDocMeta: (documentKey: string, meta: LongDocOverviewDocMeta) => void;
  reconcilePersistedOverview: (
    documentKey: string,
    payload: RagDocumentOverviewPayloadV2 | null,
    sourceType?: string,
  ) => void;
  setDocError: (documentKey: string, error: string) => void;
  clearDocumentOverview: (documentKey: string) => void;
  applyProgressEvent: (event: RagOverviewProgressEvent) => void;
  ensureGlobalProgressListener: () => void;
  startGeneration: (
    params: StartOverviewGenerationParams,
  ) => Promise<RagDocumentOverviewPayloadV2 | null>;
  pauseGeneration: (params: PauseOverviewGenerationParams) => Promise<boolean>;
}

export const useLongDocOverviewStore = create<LongDocOverviewStoreState>()((set, get) => ({
  docs: {},
  docMetaByKey: {},

  setDocMeta: (documentKey, meta) => {
    const key = documentKey.trim();
    if (!key) return;
    set((state) => {
      const prev = state.docMetaByKey[key];
      const nextItemType = meta.itemType !== undefined ? meta.itemType : prev?.itemType;
      const nextPresetId =
        meta.summaryModelPresetId !== undefined
          ? meta.summaryModelPresetId
          : prev?.summaryModelPresetId;
      if (
        prev &&
        prev.itemType === nextItemType &&
        prev.summaryModelPresetId === nextPresetId
      ) {
        return state;
      }
      return {
        docMetaByKey: {
          ...state.docMetaByKey,
          [key]: {
            itemType: nextItemType,
            summaryModelPresetId: nextPresetId,
          },
        },
      };
    });
  },

  reconcilePersistedOverview: (documentKey, payload, sourceType) => {
    const key = documentKey.trim();
    if (!key) return;
    const now = Date.now();
    const activeId =
      typeof payload?.activeRequestId === 'string' && payload.activeRequestId.trim().length > 0
        ? payload.activeRequestId.trim()
        : null;
    const hasLocalFlight = activeLocalPromises.has(key);

    if (activeId !== null) {
      settledRequestIds.delete(activeId);
    }

    set((state) => {
      const prev = state.docs[key] ?? createEmptyDocState();
      const nextRunning = activeId !== null ? true : hasLocalFlight ? prev.running : false;
      const nextRequestId =
        activeId !== null ? activeId : hasLocalFlight ? prev.requestId : null;
      if (!nextRunning && prev.requestId) {
        markRequestSettled(prev.requestId);
      }
      return {
        docs: {
          ...state.docs,
          [key]: {
            ...prev,
            overviewData: payload,
            sourceType: payload?.sourceType ?? sourceType ?? prev.sourceType,
            running: nextRunning,
            requestId: nextRequestId,
            pausing: nextRunning ? prev.pausing : false,
            progress: nextRunning ? prev.progress : null,
            lastUpdatedAt: now,
          },
        },
      };
    });

    if (activeId !== null) {
      get().ensureGlobalProgressListener();
    }
  },

  setDocError: (documentKey, error) => {
    const key = documentKey.trim();
    if (!key) return;
    set((state) => {
      const prev = state.docs[key] ?? createEmptyDocState();
      if (prev.error === error) return state;
      return {
        docs: {
          ...state.docs,
          [key]: {
            ...prev,
            error,
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });
  },

  clearDocumentOverview: (documentKey) => {
    const key = documentKey.trim();
    if (!key) return;
    set((state) => {
      const prev = state.docs[key];
      if (!prev) return state;
      return {
        docs: {
          ...state.docs,
          [key]: {
            ...prev,
            overviewData: null,
            error: '',
            ...(prev.running ? {} : { progress: null }),
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });
  },

  applyProgressEvent: (event) => {
    if (!event) return;
    const eventRequestId = typeof event.requestId === 'string' ? event.requestId.trim() : '';
    if (eventRequestId && settledRequestIds.has(eventRequestId)) {
      return;
    }
    set((state) => {
      let targetKey =
        typeof event.documentKey === 'string' && event.documentKey.trim()
          ? event.documentKey.trim()
          : '';
      if (!targetKey && eventRequestId) {
        for (const [docKey, entry] of Object.entries(state.docs)) {
          if (entry.requestId && entry.requestId === eventRequestId) {
            targetKey = docKey;
            break;
          }
        }
      }
      if (!targetKey) return state;
      const prev = state.docs[targetKey] ?? createEmptyDocState();
      // Never resurrect a completed/idle document from a late-arriving IPC progress event.
      if (!prev.running) {
        const activeLocalId = activeLocalPromises.get(targetKey);
        const matchesActiveLocal = Boolean(activeLocalId && (!eventRequestId || activeLocalId === eventRequestId));
        if (!matchesActiveLocal) {
          return state;
        }
      }
      // Ignore stale progress events from an older superseded requestId when a newer run is active.
      if (
        prev.requestId &&
        eventRequestId &&
        prev.requestId !== eventRequestId &&
        prev.running
      ) {
        return state;
      }
      return {
        docs: {
          ...state.docs,
          [targetKey]: {
            ...prev,
            running: true,
            requestId: eventRequestId || prev.requestId,
            progress: event,
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });
  },

  ensureGlobalProgressListener: () => {
    if (globalProgressListenerAttached || globalProgressListenerPromise) {
      return;
    }
    globalProgressListenerPromise = listenRagOverviewProgress((evt) => {
      useLongDocOverviewStore.getState().applyProgressEvent(evt);
    })
      .then((unlisten) => {
        globalProgressUnlisten = unlisten;
        globalProgressListenerAttached = true;
      })
      .catch(() => {
        // Bridge unavailable (e.g. non-Electron test environment).
      })
      .finally(() => {
        globalProgressListenerPromise = null;
      });
  },

  startGeneration: async (params) => {
    const {
      documentKey,
      requestId,
      sourceType,
      synthesisMode = 'full',
      targetChapterIds = [],
      request,
      generateFn = generateRagDocumentOverview,
      listenProgressFn,
      formatError,
    } = params;
    const key = documentKey.trim();
    if (!key) return null;

    // Strictly block double-start while already running for this document.
    const existing = get().docs[key];
    if (existing?.running || activeLocalPromises.has(key)) {
      return null;
    }

    settledRequestIds.delete(requestId);
    activeLocalPromises.set(key, requestId);
    set((state) => {
      const prev = state.docs[key] ?? createEmptyDocState();
      return {
        docs: {
          ...state.docs,
          [key]: {
            ...prev,
            running: true,
            pausing: false,
            requestId,
            synthesisMode,
            targetChapterIds: [...targetChapterIds],
            progress: null,
            error: '',
            sourceType: sourceType ?? prev.sourceType,
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });

    // Attach global listener lazily once; if caller injected a custom test listener,
    // bind it for this run and route events into the store so store-lifted progress works in tests too.
    let customUnlisten: (() => void) | null = null;
    if (listenProgressFn && listenProgressFn !== listenRagOverviewProgress) {
      try {
        customUnlisten = await listenProgressFn((evt) => {
          const normalizedEvt: RagOverviewProgressEvent = {
            ...evt,
            documentKey: evt.documentKey || key,
          };
          useLongDocOverviewStore.getState().applyProgressEvent(normalizedEvt);
        });
      } catch {
        customUnlisten = null;
      }
    } else {
      get().ensureGlobalProgressListener();
    }

    try {
      const result = await generateFn(request);
      const stillActive =
        typeof result?.activeRequestId === 'string' && result.activeRequestId.trim().length > 0
          ? result.activeRequestId.trim()
          : null;
      if (!stillActive) {
        markRequestSettled(requestId);
      }
      set((state) => {
        const prev = state.docs[key] ?? createEmptyDocState();
        return {
          docs: {
            ...state.docs,
            [key]: {
              ...prev,
              overviewData: result,
              sourceType: result?.sourceType ?? sourceType ?? prev.sourceType,
              running: Boolean(stillActive),
              pausing: false,
              requestId: stillActive,
              progress: stillActive ? prev.progress : null,
              error: '',
              lastUpdatedAt: Date.now(),
            },
          },
        };
      });
      return result;
    } catch (err) {
      markRequestSettled(requestId);
      const formatted = formatError
        ? formatError(err)
        : err instanceof Error
          ? err.message
          : String(err);
      set((state) => {
        const prev = state.docs[key] ?? createEmptyDocState();
        return {
          docs: {
            ...state.docs,
            [key]: {
              ...prev,
              running: false,
              pausing: false,
              requestId: null,
              progress: null,
              error: formatted,
              lastUpdatedAt: Date.now(),
            },
          },
        };
      });
      return null;
    } finally {
      customUnlisten?.();
      if (activeLocalPromises.get(key) === requestId) {
        activeLocalPromises.delete(key);
      }
    }
  },

  pauseGeneration: async ({
    documentKey,
    sourceType,
    pauseFn = pauseRagDocumentOverview,
    formatError,
  }) => {
    const key = documentKey.trim();
    if (!key) return false;
    const current = get().docs[key];
    if (!current || (!current.running && !current.requestId && !current.overviewData?.activeRequestId)) {
      return false;
    }
    if (current.pausing) return false;

    const requestId =
      current.requestId ??
      (typeof current.overviewData?.activeRequestId === 'string'
        ? current.overviewData.activeRequestId
        : null);

    set((state) => {
      const prev = state.docs[key] ?? createEmptyDocState();
      return {
        docs: {
          ...state.docs,
          [key]: {
            ...prev,
            pausing: true,
            lastUpdatedAt: Date.now(),
          },
        },
      };
    });

    try {
      const payload: PauseRagDocumentOverviewOptions = {
        ...(requestId ? { requestId } : {}),
        documentKey: key,
        ...(sourceType || current.sourceType
          ? { sourceType: sourceType ?? current.sourceType }
          : {}),
      };
      await (
        pauseFn as (
          req: PauseRagDocumentOverviewOptions,
        ) => Promise<{ paused: boolean; requestId?: string }>
      )(payload);
      return true;
    } catch (err) {
      const formatted = formatError
        ? formatError(err)
        : err instanceof Error
          ? err.message
          : String(err);
      set((state) => {
        const prev = state.docs[key] ?? createEmptyDocState();
        return {
          docs: {
            ...state.docs,
            [key]: {
              ...prev,
              error: formatted,
              lastUpdatedAt: Date.now(),
            },
          },
        };
      });
      return false;
    } finally {
      set((state) => {
        const prev = state.docs[key];
        if (!prev) return state;
        const clearingReconciled = !activeLocalPromises.has(key);
        if (clearingReconciled && requestId) {
          markRequestSettled(requestId);
        }
        return {
          docs: {
            ...state.docs,
            [key]: {
              ...prev,
              pausing: false,
              // If paused a backend-reconciled run (no local awaited promise), exit running state cleanly.
              ...(clearingReconciled
                ? { running: false, requestId: null, progress: null }
                : {}),
              lastUpdatedAt: Date.now(),
            },
          },
        };
      });
    }
  },
}));

export function resetLongDocOverviewStore(): void {
  globalProgressUnlisten?.();
  globalProgressUnlisten = null;
  globalProgressListenerAttached = false;
  globalProgressListenerPromise = null;
  activeLocalPromises.clear();
  settledRequestIds.clear();
  useLongDocOverviewStore.setState({ docs: {}, docMetaByKey: {} });
}
