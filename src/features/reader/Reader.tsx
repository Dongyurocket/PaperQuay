import {
  EXTERNAL_LIBRARY_WRITE_EVENT,
  EXTERNAL_RAG_WRITE_EVENT,
} from '../../services/externalWrite';
import { resolvePdfLocator } from '../../services/pdfLocators';
import { mapAnchorJump } from './readerAttachments';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { getCurrentWindow } from '../../platform/electron/window';

import {
  JUMP_TO_NOTE_ANCHOR_EVENT,
  OPEN_GLOBAL_QA_SESSION_EVENT,
  OPEN_LIBRARY_PAPER_EVENT,
  OPEN_PREFERENCES_EVENT,
  OPEN_STANDALONE_PDF_EVENT,
  type JumpToNoteAnchorEventDetail,
  type OpenGlobalQaSessionEventDetail,
  type OpenLibraryPaperEventDetail,
  type OpenPreferencesEventDetail,
} from '../../app/appEvents';
import { localPathsExist, repairMineruCacheImages, selectDirectory, selectLocalPdfSource } from '../../services/desktop';
import { ragCompactStorage, ragStorageStats } from '../../services/rag';
import { evictPreparedRagDocumentCache } from '../../services/localRag';
import { buildMineruCachePathCandidates } from '../../utils/mineruCache';
import { formatFileSize } from '../../utils/files';
import {
  addLibraryAttachment,
  getLibraryPaper,
  listAllLibraryPapers,
  listLibraryCategories,
} from '../../services/library';
import { AppLocaleProvider } from '../../i18n/uiLanguage';
import { getHomeTabTitle, HOME_TAB_ID, type ReaderTab, useTabsStore } from '../../stores/useTabsStore';
import {
  createQaSession,
  type ReaderTabBridgeState,
} from './documentReaderShared';
import type {
  LiteratureCategory,
  LiteraturePaper,
  LiteraturePaperTaskKind,
  LiteraturePaperTaskState,
} from '../../types/library';
import { ATTACHMENT_KIND_TRANSLATED_PDF } from '../../utils/libraryPaper';
import { remapPaperHistoryPaths } from '../../utils/paperHistory';
import type {
  RagStorageStats,
  DocumentChatSession,
  ReaderFontFamily,
  TranslationDisplayMode,
  WorkspaceItem,
} from '../../types/reader';
import DocumentReaderTab from './DocumentReaderTab';
import { chooseMountedReaderTabIds, collectBusyReaderTabIds } from './readerResourceBudget';
import { canSeedInitialQaSession } from './readerQaSessionLifecycle';
import { AssistantSidebar } from './AssistantSidebar';
import { resolveSidebarEffectivePanel, shouldRenderAssistantSidebar } from './readerDetachedSidebar';
import {
  isPaneResizeActive,
  RESIZE_END_EVENT,
  usePaneResizeSession,
} from '../../ui/paneResizeSession';
import LiteratureLibraryView from '../literature/LiteratureLibraryView';
import { mineruOutputPathCandidatesForPaper } from '../literature/literatureLibraryUtils';
import TranslatedPdfLanguageConfirmDialog from '../literature/components/TranslatedPdfLanguageConfirmDialog';
import type { TranslatedLanguageEditRequest } from '../literature/hooks/useMetadataJobs';
import { createPaperSnapshotReads, newestPaperSnapshot, subscribeNativePaperSnapshots } from '../literature/nativePaperSnapshots';
import {
  emitLibraryMetadataEnrichRequest,
  emitNativePaperUpdated,
  LIBRARY_CATEGORIES_UPDATED_EVENT,
  LIBRARY_PAPERS_DELETED_EVENT,
  LIBRARY_PAPERS_IMPORTED_EVENT,
  LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT,
  NATIVE_PAPER_UPDATED_EVENT,
  type LibraryPapersDeletedDetail,
  type LibraryRagMembershipUpdatedDetail,
} from '../literature/libraryEvents';
import { readPdfPageCount } from '../literature/pdfPageCount';
import ReaderPreferencesWindow from './ReaderPreferencesWindow';
import { useReaderLibraryActions } from './useReaderLibraryActions';
import { useReaderRagIndexActions } from './useReaderRagIndexActions';
import { useReaderLibraryPreview } from './useReaderLibraryPreview';
import { useReaderSettings } from './useReaderSettings';
import { useReaderZoteroSync } from './useReaderZoteroSync';
import {
  buildPaperTaskState as buildLocalizedPaperTaskState,
} from './paperTaskState';
import {
  clampAssistantPanelWidthToMainWidth,
  syncAssistantPanelWidthToHost,
} from './readerWorkspaceShared';
import { useReaderLayoutStore } from '../../stores/useReaderLayoutStore';
import { clearTabHover } from '../../stores/useReaderHoverStore';
import { removeReaderQaBridge, useReaderQaBridgeStore } from '../../stores/useReaderQaBridgeStore';
import { createReaderQaTabActions, removeReaderQaTab, useReaderQaStore } from '../../stores/useReaderQaStore';
import {
  mergeLocalPdfPath,
  createNativeLibraryWorkspaceItem,
  resolveLanguageLabel,
  type PreferencesSectionKey,
} from './readerShared';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';
import { normalizeNotePaperTarget } from '../notes/notePaperTarget';

const EMPTY_READER_QA_SESSIONS: DocumentChatSession[] = [];
const NATIVE_MINERU_STATUS_UPDATED_EVENT = 'paperquay:native-mineru-status-updated';
const READER_TOAST_DEDUP_WINDOW_MS = 1500;

function resolvePaperSqlMineruStatus(
  paper: LiteraturePaper,
): 'parsed' | 'missing' | 'unknown' | null {
  const status = (paper as LiteraturePaper & { mineruStatus?: unknown }).mineruStatus;
  if (status === 'parsed' || status === 'available') return 'parsed';
  if (status === 'missing') return 'missing';
  if (status === 'unknown') return 'unknown';
  return null;
}

function isTransientReaderStatusMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;
  if (
    /^(?:正在|批量.+中[:：]|Checking\b|Parsing\b|Preparing\b|Translating\b|Testing\b|Loading\b|Indexing\b|Running\b)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return /(?:\.\.\.|…)$/.test(trimmed);
}

function isStatusAlreadyToastedBySubHook(message: string): boolean {
  return /(?:均与当前解析\/清洗结果一致，无需刷新|all match current parsed\/cleaned content; no refresh needed)/i.test(
    message,
  );
}

function resolveReaderStatusToastTone(message: string): 'error' | 'success' | 'info' {
  if (
    /(?:失败|错误|无法|缺少|没有找到|不可用|\bfailed\b|\berror\b|\bcannot\b|\bcould not\b|\bmissing\b|\bno openable\b|\bno paper\b|\bno usable\b)/i.test(
      message,
    )
  ) {
    return 'error';
  }
  if (
    /(?:完成|成功|已导出|已更新|已纳入|已复用|已选择|已找到|已提交|已读取|已附加|\bfinished\b|\bcomplete\b|\bcompleted\b|\bconnected\b|\bexported\b|\bupdated\b|\bindexed\b|\breused\b|\bselected\b|\bfound\b|\bsubmitted\b|\bloaded\b|\battached\b|\bcompacted\b|\badopted\b)/i.test(
      message,
    )
  ) {
    return 'success';
  }
  return 'info';
}

interface ReaderProps {  workspaceActive?: boolean;
}

function resolveNoteAnchorWorkspaceId(detail: JumpToNoteAnchorEventDetail) {
  const rawTarget = (
    detail.targetPaperId ||
    detail.anchorPaperId ||
    detail.notePaperId ||
    ''
  ).trim();

  return normalizeNotePaperTarget(rawTarget);
}

function isNoteAnchorJumpForWorkspace(
  detail: JumpToNoteAnchorEventDetail | null,
  workspaceId: string,
) {
  return Boolean(detail && resolveNoteAnchorWorkspaceId(detail) === workspaceId);
}

function areReaderTabBridgeStatesEqual(
  left: ReaderTabBridgeState | null | undefined,
  right: ReaderTabBridgeState | null | undefined,
) {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.translating === right.translating &&
    left.qaRunning === right.qaRunning &&
    left.translatedCount === right.translatedCount &&
    left.onDetachAssistant === right.onDetachAssistant &&
    left.onAttachAssistant === right.onAttachAssistant &&
    left.onTranslate === right.onTranslate &&
    left.onCancelTranslate === right.onCancelTranslate &&
    left.onClearTranslations === right.onClearTranslations &&
    left.onCloudParse === right.onCloudParse &&
    left.onGenerateSummary === right.onGenerateSummary
  );
}

interface ActiveAssistantSidebarProps {
  tabId: string;
  workspaceActive: boolean;
  readerMainRef: RefObject<HTMLDivElement | null>;
  l: (zh: string, en: string) => string;
  onDetach?: () => void;
  onAttachBack?: () => void;
}

const ActiveAssistantSidebar = memo(function ActiveAssistantSidebar({
  tabId,
  workspaceActive,
  readerMainRef,
  l,
  onDetach,
  onAttachBack,
}: ActiveAssistantSidebarProps) {
  const assistantSidebarProps = useReaderQaBridgeStore((state) =>
    workspaceActive && tabId ? state.bridges[tabId] ?? null : null,
  );
  const readerAssistantDetached = useReaderLayoutStore((state) => state.assistantDetached);
  const readerAssistantPanelWidth = useReaderLayoutStore((state) => state.assistantPanelWidth);
  const setReaderAssistantPanelWidth = useReaderLayoutStore((state) => state.setAssistantPanelWidth);
  const persistReaderAssistantPanelWidth = useReaderLayoutStore((state) => state.persistAssistantPanelWidth);
  const latestAssistantPanelWidthRef = useRef(readerAssistantPanelWidth);
  const latestMainWidthRef = useRef(0);
  latestAssistantPanelWidthRef.current = readerAssistantPanelWidth;
  const startAssistantPanelResize = usePaneResizeSession();

  const showSidebar = shouldRenderAssistantSidebar(Boolean(assistantSidebarProps));
  const effectiveAssistantPanel = assistantSidebarProps
    ? resolveSidebarEffectivePanel(assistantSidebarProps.activePanel, readerAssistantDetached)
    : null;

  useLayoutEffect(() => {
    const main = readerMainRef.current;
    if (!main) return;
    const mainRect = main.getBoundingClientRect();
    if (mainRect.width > 0) {
      latestMainWidthRef.current = mainRect.width;
    }
    const committedWidth = mainRect.width > 0
      ? clampAssistantPanelWidthToMainWidth(readerAssistantPanelWidth, mainRect.width)
      : readerAssistantPanelWidth;
    main.style.setProperty(
      '--assistant-committed-width',
      `${committedWidth}px`,
    );
  }, [readerAssistantPanelWidth, readerMainRef]);

  useEffect(() => {
    const root = readerMainRef.current;
    return () => {
      root?.style.removeProperty('--assistant-committed-width');
    };
  }, [readerMainRef]);

  useEffect(() => {
    const main = readerMainRef.current;
    if (!main) return undefined;
    const syncToHostWidth = () => {
      const mainRect = main.getBoundingClientRect();
      if (mainRect.width > 0) {
        latestMainWidthRef.current = mainRect.width;
      }
      syncAssistantPanelWidthToHost({
        currentWidth: latestAssistantPanelWidthRef.current,
        hostWidth: mainRect.width,
        resizing: isPaneResizeActive(),
        onClamp: (nextWidth) => {
          main.style.setProperty('--assistant-committed-width', `${nextWidth}px`);
          latestAssistantPanelWidthRef.current = nextWidth;
          setReaderAssistantPanelWidth(nextWidth);
          persistReaderAssistantPanelWidth();
        },
      });
    };

    syncToHostWidth();
    window.addEventListener('resize', syncToHostWidth);
    window.addEventListener(RESIZE_END_EVENT, syncToHostWidth);
    return () => {
      window.removeEventListener('resize', syncToHostWidth);
      window.removeEventListener(RESIZE_END_EVENT, syncToHostWidth);
    };
  }, [
    persistReaderAssistantPanelWidth,
    readerMainRef,
    setReaderAssistantPanelWidth,
  ]);

  const handleAssistantPanelResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const main = readerMainRef.current;
    const mainRect = main?.getBoundingClientRect();
    if (!main || !mainRect || mainRect.width <= 0) return;
    latestMainWidthRef.current = mainRect.width;
    const initialWidth = clampAssistantPanelWidthToMainWidth(
      latestAssistantPanelWidthRef.current,
      mainRect.width,
    );
    if (initialWidth !== latestAssistantPanelWidthRef.current) {
      main.style.setProperty('--assistant-committed-width', `${initialWidth}px`);
      latestAssistantPanelWidthRef.current = initialWidth;
      setReaderAssistantPanelWidth(initialWidth);
      persistReaderAssistantPanelWidth();
    }
    const refreshCurrentMainWidth = () => {
      const currentRect = main.getBoundingClientRect();
      if (currentRect.width > 0) {
        latestMainWidthRef.current = currentRect.width;
      }
      return latestMainWidthRef.current > 0
        ? latestMainWidthRef.current
        : mainRect.width;
    };
    const separator = main.querySelector<HTMLElement>('[data-assistant-resize-separator]');
    const resizeFill = main.querySelector<HTMLElement>('[data-assistant-resize-fill]');
    const assistantContent = main.querySelector<HTMLElement>('[data-assistant-content-size]');
    const frozenContentWidth = assistantContent?.getBoundingClientRect().width ?? 0;
    let fillMode: 'expand' | 'shrink' | null = null;
    const clearPreview = () => {
      if (resizeFill) {
        resizeFill.style.transform = 'scaleX(0)';
        resizeFill.style.removeProperty('background');
      }
      separator?.style.removeProperty('transform');
      fillMode = null;
    };
    startAssistantPanelResize.begin<number>(event, {
      kind: 'assistant',
      root: main,
      initial: initialWidth,
      onStart: () => {
        if (separator) separator.style.transform = 'translate3d(0px, 0, 0)';
      },
      resolve: (moveEvent) =>
        clampAssistantPanelWidthToMainWidth(
          initialWidth + event.clientX - moveEvent.clientX,
          latestMainWidthRef.current > 0
            ? latestMainWidthRef.current
            : mainRect.width,
        ),
      preview: (nextWidth) => {
        const delta = nextWidth - frozenContentWidth;
        const nextFillMode = delta > 0 ? 'expand' : delta < 0 ? 'shrink' : null;
        if (resizeFill && nextFillMode !== fillMode) {
          resizeFill.style.removeProperty('background');
          fillMode = nextFillMode;
        }
        if (resizeFill && delta > 0) {
          resizeFill.style.transform =
            `translate3d(${8 - delta}px, 0, 0) scaleX(${delta})`;
          resizeFill.style.background = 'var(--pq-surface-1)';
        } else if (resizeFill && delta < 0) {
          resizeFill.style.transform = `translate3d(0px, 0, 0) scaleX(${8 - delta})`;
          resizeFill.style.background = 'var(--pq-bg-secondary)';
        } else if (resizeFill) {
          resizeFill.style.transform = 'scaleX(0)';
        }
        if (separator && frozenContentWidth > 0) {
          separator.style.transform = `translate3d(${frozenContentWidth - nextWidth}px, 0, 0)`;
        }
      },
      commit: (nextWidth) => {
        const committedWidth = clampAssistantPanelWidthToMainWidth(
          nextWidth,
          refreshCurrentMainWidth(),
        );
        main.style.setProperty('--assistant-committed-width', `${committedWidth}px`);
        clearPreview();
        latestAssistantPanelWidthRef.current = committedWidth;
        setReaderAssistantPanelWidth(committedWidth);
        persistReaderAssistantPanelWidth();
      },
      cancel: () => {
        clearPreview();
        const restoredWidth = clampAssistantPanelWidthToMainWidth(
          initialWidth,
          refreshCurrentMainWidth(),
        );
        main.style.setProperty('--assistant-committed-width', `${restoredWidth}px`);
        if (restoredWidth !== latestAssistantPanelWidthRef.current) {
          latestAssistantPanelWidthRef.current = restoredWidth;
          setReaderAssistantPanelWidth(restoredWidth);
          persistReaderAssistantPanelWidth();
        }
      },
    });
  };

  if (!showSidebar || !assistantSidebarProps) {
    return null;
  }

  return (
    <div
      data-assistant-resize-group
      className="relative isolate flex min-h-0 shrink-0 self-stretch"
    >
      <div data-assistant-resize-fill aria-hidden="true" />
      {effectiveAssistantPanel ? (
        <div
          role="separator"
          data-assistant-resize-separator
          aria-orientation="vertical"
          aria-label={l('调整问答侧栏宽度', 'Resize assistant sidebar')}
          onPointerDown={handleAssistantPanelResizeStart}
          className="group relative z-20 ml-auto w-2 shrink-0 cursor-col-resize bg-transparent transition-all duration-200"
        >
          <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[var(--pq-border-strong)] transition-all duration-200 group-hover:w-[3px] group-hover:bg-[var(--pq-accent-bg)]" />
          <div className="absolute left-1/2 top-1/2 h-14 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--pq-surface-3)] transition-all duration-200 group-hover:w-1.5 group-hover:bg-[var(--pq-accent)]" />
        </div>
      ) : null}

      <aside data-assistant-resize-host className="flex min-h-0 shrink-0 self-stretch">
        <AssistantSidebar
          {...assistantSidebarProps}
          panelWidth={readerAssistantPanelWidth}
          chatLayoutMode="compact"
          chatDetached={readerAssistantDetached}
          onDetach={onDetach}
          onAttachBack={readerAssistantDetached ? onAttachBack : undefined}
        />
      </aside>
    </div>
  );
});

function Reader({ workspaceActive = true }: ReaderProps) {
  const appWindow = getCurrentWindow();
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const openTab = useTabsStore((state) => state.openTab);
  const setHomeTabTitle = useTabsStore((state) => state.setHomeTabTitle);

  const [statusMessage, setStatusMessageState] = useState('');
  const [error, setErrorState] = useState('');
  const [statusSeq, setStatusSeq] = useState(0);
  const [errorSeq, setErrorSeq] = useState(0);
  const recentlyToastedBySubHookRef = useRef<Map<string, number>>(new Map());
  const lastBridgedToastRef = useRef<{ kind: 'error' | 'status'; message: string; at: number } | null>(null);

  const markFeedbackAlreadyToasted = useCallback((message: string) => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const now = Date.now();
    const map = recentlyToastedBySubHookRef.current;
    map.set(trimmed, now);
    for (const [key, timestamp] of map.entries()) {
      if (now - timestamp > 2500) {
        map.delete(key);
      }
    }
  }, []);

  const setStatusMessage = useCallback((value: string) => {
    setStatusMessageState(value);
    if (value.trim()) {
      setStatusSeq((seq) => seq + 1);
    }
  }, []);

  const setError = useCallback((value: string) => {
    setErrorState(value);
    if (value.trim()) {
      setErrorSeq((seq) => seq + 1);
    }
  }, []);

  const {
    configHydrated,
    configLoadError,
    l,
    librarySettings,
    qaModelPresets,
    readerSecrets,
    settings,
    setZoteroLocalDataDir,
    summaryConfigured,
    summaryModelPreset,
    syncNativeLibraryZoteroDir,
    translationModelPreset,
    updateNativeLibrarySettings,
    updateQaModelPreset,
    updateReaderSecret,
    updateSetting,
    addQaModelPreset,
    removeQaModelPreset,
    zoteroLocalDataDir,
  } = useReaderSettings({
    setError,
    setStatusMessage,
  });

  // R3 & S3：将 Reader 级错误与关键终态状态桥接到全局 toast（位于设置弹窗之上），
  // 避免重复弹屏，彻底消除 statusMessage / error 丢弃黑洞。
  useEffect(() => {
    const normalized = error.trim();
    if (!normalized || errorSeq === 0) {
      return;
    }
    if (configLoadError.trim() && normalized === configLoadError.trim()) {
      return;
    }
    const now = Date.now();
    const subHookAt = recentlyToastedBySubHookRef.current.get(normalized);
    if (subHookAt !== undefined && now - subHookAt < 2500) {
      return;
    }
    const previous = lastBridgedToastRef.current;
    if (previous && previous.message === normalized && now - previous.at < READER_TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    lastBridgedToastRef.current = { kind: 'error', message: normalized, at: now };
    toast.error(normalized, { key: 'reader-error' });
  }, [configLoadError, error, errorSeq]);

  useEffect(() => {
    const normalized = statusMessage.trim();
    if (!normalized || statusSeq === 0) {
      return;
    }
    if (normalized === error.trim()) {
      return;
    }
    if (configLoadError.trim() && normalized === configLoadError.trim()) {
      return;
    }
    if (isTransientReaderStatusMessage(normalized) || isStatusAlreadyToastedBySubHook(normalized)) {
      return;
    }
    const now = Date.now();
    const subHookAt = recentlyToastedBySubHookRef.current.get(normalized);
    if (subHookAt !== undefined && now - subHookAt < 2500) {
      return;
    }
    const previous = lastBridgedToastRef.current;
    if (previous && previous.message === normalized && now - previous.at < READER_TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    lastBridgedToastRef.current = { kind: 'status', message: normalized, at: now };
    const tone = resolveReaderStatusToastTone(normalized);
    if (tone === 'error') {
      toast.error(normalized, { key: 'reader-status' });
    } else if (tone === 'success') {
      toast.success(normalized, { key: 'reader-status' });
    } else {
      toast.info(normalized, { key: 'reader-status' });
    }
  }, [configLoadError, error, statusMessage, statusSeq]);

  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [preferredPreferencesSection, setPreferredPreferencesSection] = useState<PreferencesSectionKey | undefined>(undefined);
  const readerMainRef = useRef<HTMLDivElement | null>(null);

  const [standaloneItems, setStandaloneItems] = useState<WorkspaceItem[]>([]);
  const [nativeLibraryItems, setNativeLibraryItems] = useState<WorkspaceItem[]>([]);
  const [translatedPdfAttachDraft, setTranslatedPdfAttachDraft] = useState<{ item: WorkspaceItem; sourcePath: string } | null>(null);
  const [translatedLanguageEditRequest, setTranslatedLanguageEditRequest] = useState<TranslatedLanguageEditRequest | null>(null);
  const clearTranslatedLanguageEdit = useCallback(() => setTranslatedLanguageEditRequest(null), []);
  const [selectedLibraryItemId, setSelectedLibraryItemId] = useState<string | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [readerBridges, setReaderBridges] = useState<Record<string, ReaderTabBridgeState>>({});
  const [tabByteEstimates, setTabByteEstimates] = useState<Record<string, number>>({});
  const handleTabMemoryEstimateChange = useCallback((tabId: string, bytes: number) => {
    const safeBytes = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
    setTabByteEstimates((current) => {
      if (current[tabId] === safeBytes) {
        return current;
      }
      return { ...current, [tabId]: safeBytes };
    });
  }, []);
  const [pinnedEditors, setPinnedEditors] = useState<Record<string, WorkspaceItem>>({});
  const pinEditor = useCallback((tabId: string, view?: WorkspaceItem) => {
    setPinnedEditors(previous => {
      const next = { ...previous };
      if (view) next[tabId] = view;
      else delete next[tabId];
      return next;
    });
  }, []);
  const [recentReaderTabIds, setRecentReaderTabIds] = useState<string[]>([]);
  const activeReaderTabId = useMemo(() => {
    const tab = tabs.find((item) => item.id === activeTabId);
    return tab?.type === 'reader' ? tab.id : '';
  }, [activeTabId, tabs]);
  const readerQaActions = useMemo(
    () => createReaderQaTabActions(activeReaderTabId),
    [activeReaderTabId],
  );
  const readerQaSessions = useReaderQaStore(
    (state) => (activeReaderTabId ? state.tabs[activeReaderTabId]?.qaSessions : undefined)
      ?? EMPTY_READER_QA_SESSIONS,
  );
  const readerQaGlobalSessions = useReaderQaStore(
    (state) => (activeReaderTabId ? state.tabs[activeReaderTabId]?.qaGlobalSessions : undefined)
      ?? EMPTY_READER_QA_SESSIONS,
  );
  const readerQaExternalSessionId = useReaderQaStore(
    (state) => (activeReaderTabId ? state.tabs[activeReaderTabId]?.qaExternalSession?.id : undefined)
      ?? '',
  );
  const readerSelectedQaSessionId = useReaderQaStore(
    (state) => (activeReaderTabId ? state.tabs[activeReaderTabId]?.selectedQaSessionId : undefined)
      ?? '',
  );
  const readerSelectedQaPresetId = useReaderQaStore(
    (state) => (activeReaderTabId ? state.tabs[activeReaderTabId]?.selectedQaPresetId : undefined)
      ?? '',
  );
  const {
    setQaSessions: setReaderQaSessions,
    setSelectedQaSessionId: setReaderSelectedQaSessionId,
    setSelectedQaPresetId: setReaderSelectedQaPresetId,
  } = readerQaActions;
  const [libraryPaperStatuses, setLibraryPaperStatuses] = useState<Record<string, { mineruParsed?: boolean }>>({});
  const [notePaperCandidates, setNotePaperCandidates] = useState<LiteraturePaper[]>([]);
  const [libraryCategories, setLibraryCategories] = useState<LiteratureCategory[]>([]);
  const [resolvedLibraryPapers, setResolvedLibraryPapers] = useState<Record<string, LiteraturePaper>>({});
  const latestPapers = useRef<Record<string, LiteraturePaper>>({});
  const paperReads = useMemo(() => createPaperSnapshotReads(getLibraryPaper), []);
  // Events and IPC completions can run before React commits the previous state update.
  const rememberPaper = useCallback((incoming: LiteraturePaper) => {
    const current = latestPapers.current[incoming.id];
    const paper = newestPaperSnapshot(current, incoming);
    if (paper !== current) {
      latestPapers.current = { ...latestPapers.current, [paper.id]: paper };
      setResolvedLibraryPapers(latestPapers.current);
    }
    return paper;
  }, []);
  const readPaperById = useCallback(async (id: string) => {
    const fresh = await paperReads.read(id);
    if (fresh === undefined) return latestPapers.current[id] ?? null;
    return fresh && rememberPaper(fresh);
  }, [paperReads, rememberPaper]);
  // 全库 RAG 候选：每次打开设置弹窗或收到导入/文库/MinerU/外部写事件时刷新，
  // 优先读取 SQLite paper_processing_status（paper.mineruStatus），避免一次性冻结与全库逐篇磁盘探针。
  const [ragLibraryItems, setRagLibraryItems] = useState<WorkspaceItem[]>([]);
  const [ragLibraryMineruParsed, setRagLibraryMineruParsed] =
    useState<Record<string, boolean | undefined>>({});
  const [ragLibraryRefreshVersion, setRagLibraryRefreshVersion] = useState(0);
  const ragLibraryDirtyRef = useRef(true);
  const ragLibraryGenerationRef = useRef(0);
  const preferencesOpenRef = useRef(preferencesOpen);
  preferencesOpenRef.current = preferencesOpen;
  const repairingMineruImagesRef = useRef(false);
  const [ragStorageInfo, setRagStorageInfo] = useState<RagStorageStats | null>(null);
  const [ragCompacting, setRagCompacting] = useState(false);
  const notePaperCandidatesDirtyRef = useRef(true);
  const notePaperCandidatesGenerationRef = useRef(0);
  const [notePaperCandidatesRefreshVersion, setNotePaperCandidatesRefreshVersion] = useState(0);
  const showReaderAssistantSidebarRef = useRef(false);
  const resolvedLibraryPaperIdsRef = useRef<Set<string>>(new Set());
  const [attachmentRequest, setAttachmentRequest] = useState<{ paperId: string; attachmentId?: string }>();
  const [pendingNoteAnchorJump, setPendingNoteAnchorJump] =
    useState<JumpToNoteAnchorEventDetail | null>(null);

  const {
    mineruApiToken,
    translationApiKey,
    summaryApiKey,
    embeddingApiKey,
    zoteroApiKey,
    zoteroUserId,
  } = readerSecrets;

  const createPaperTaskState = useCallback(
    (
      kind: LiteraturePaperTaskKind,
      status: LiteraturePaperTaskState['status'],
      message: string,
      completed?: number | null,
      total?: number | null,
    ) =>
      buildLocalizedPaperTaskState({
        locale: settings.uiLanguage,
        kind,
        status,
        message,
        completed,
        total,
      }),
    [settings.uiLanguage],
  );

  useEffect(() => {
    setHomeTabTitle(getHomeTabTitle(settings.uiLanguage));
  }, [setHomeTabTitle, settings.uiLanguage]);

  // S4：订阅文库导入、文献变更、MinerU 状态更新及外部 library/rag 写入，触发置脏刷新。
  useEffect(() => {
    let debounceTimer: number | undefined;
    const scheduleDirtyRefresh = () => {
      ragLibraryDirtyRef.current = true;
      if (!preferencesOpenRef.current) {
        return;
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        setRagLibraryRefreshVersion((version) => version + 1);
      }, 250);
    };

    const handleNativeMineruStatusUpdated = (event: Event) => {
      const detail = (event as CustomEvent<{ paperId?: string; mineruParsed?: boolean }>).detail;
      if (detail?.paperId && typeof detail.mineruParsed === 'boolean') {
        const workspaceId = `native-library:${detail.paperId}`;
        setRagLibraryMineruParsed((current) =>
          current[workspaceId] === detail.mineruParsed
            ? current
            : { ...current, [workspaceId]: detail.mineruParsed },
        );
      }
      scheduleDirtyRefresh();
    };

    window.addEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(NATIVE_PAPER_UPDATED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, scheduleDirtyRefresh);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, scheduleDirtyRefresh);
    window.addEventListener(EXTERNAL_RAG_WRITE_EVENT, scheduleDirtyRefresh);
    window.addEventListener(NATIVE_MINERU_STATUS_UPDATED_EVENT, handleNativeMineruStatusUpdated);

    return () => {
      window.clearTimeout(debounceTimer);
      window.removeEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(NATIVE_PAPER_UPDATED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(EXTERNAL_RAG_WRITE_EVENT, scheduleDirtyRefresh);
      window.removeEventListener(NATIVE_MINERU_STATUS_UPDATED_EVENT, handleNativeMineruStatusUpdated);
    };
  }, []);

  useEffect(() => {
    if (!preferencesOpen || !configHydrated) {
      return undefined;
    }

    const generation = ++ragLibraryGenerationRef.current;
    ragLibraryDirtyRef.current = false;
    let cancelled = false;
    const isStale = () => cancelled || generation !== ragLibraryGenerationRef.current;

    void (async () => {
      try {
        const papers = await listAllLibraryPapers({
          sortBy: 'updatedAt',
          sortDirection: 'desc',
        });
        const entries = papers
          .map((paper) => ({
            paper,
            item: createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir),
          }))
          .filter((entry): entry is { paper: LiteraturePaper; item: WorkspaceItem } =>
            Boolean(entry.item),
          );

        if (isStale()) return;
        setRagLibraryItems(entries.map((entry) => entry.item));

        const parsed: Record<string, boolean | undefined> = {};
        const unknownEntries: Array<{ paper: LiteraturePaper; item: WorkspaceItem }> = [];

        for (const entry of entries) {
          const sqlStatus = resolvePaperSqlMineruStatus(entry.paper);
          if (sqlStatus === 'parsed') {
            parsed[entry.item.workspaceId] = true;
          } else if (sqlStatus === 'missing') {
            parsed[entry.item.workspaceId] = false;
          } else {
            unknownEntries.push(entry);
          }
        }

        if (unknownEntries.length === 0) {
          setRagLibraryMineruParsed(parsed);
          return;
        }

        // 先应用 SQLite 已知状态，仅对 unknown 项执行磁盘探针。
        setRagLibraryMineruParsed((current) => ({ ...current, ...parsed }));

        const pathSets = unknownEntries.map((entry) =>
          mineruOutputPathCandidatesForPaper(
            entry.paper,
            settings.mineruCacheDir,
            settings.autoLoadSiblingJson,
            librarySettings?.storageDir,
          ),
        );
        const allPaths = Array.from(new Set(pathSets.flat()));
        const existence = new Map<string, boolean>();
        const batchSize = 200;

        for (let index = 0; index < allPaths.length; index += batchSize) {
          const slice = allPaths.slice(index, index + batchSize);
          const found = await localPathsExist(slice);
          slice.forEach((path, pathIndex) => existence.set(path, found[pathIndex] === true));
          if (isStale()) return;
        }

        unknownEntries.forEach((entry, index) => {
          parsed[entry.item.workspaceId] = pathSets[index].some(
            (path) => existence.get(path) === true,
          );
        });
        if (!isStale()) {
          setRagLibraryMineruParsed(parsed);
        }
      } catch {
        // 允许下次打开设置或事件到达时重试。
        ragLibraryDirtyRef.current = true;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    configHydrated,
    librarySettings?.storageDir,
    preferencesOpen,
    ragLibraryRefreshVersion,
    settings.autoLoadSiblingJson,
    settings.mineruCacheDir,
  ]);

  useEffect(() => {
    if (!activeReaderTabId) {
      return;
    }

    const fallbackPresetId =
      qaModelPresets.find((preset) => preset.id === settings.qaActivePresetId)?.id ??
      qaModelPresets[0]?.id ??
      '';

    if (!fallbackPresetId) {
      return;
    }

    if (qaModelPresets.some((preset) => preset.id === readerSelectedQaPresetId)) {
      return;
    }

    setReaderSelectedQaPresetId(fallbackPresetId);
  }, [activeReaderTabId, qaModelPresets, readerSelectedQaPresetId, setReaderSelectedQaPresetId, settings.qaActivePresetId]);

  useEffect(() => {
    if (!activeReaderTabId) {
      return;
    }

    // 历史恢复由 DocumentReaderTab 的 effect 完成（restorePaperQaHistory 至少写入一个会话）。
    // 这里若在恢复完成前抢先写入初始会话，会覆盖刚恢复的历史，
    // 并让问答就绪标记永远对不上，提交的提问会被静默丢弃。
    if (!canSeedInitialQaSession(useReaderQaStore.getState().tabs[activeReaderTabId])) {
      return;
    }

    if (readerQaSessions.length === 0 && readerQaGlobalSessions.length === 0) {
      const initialSession = createQaSession(settings.uiLanguage);

      setReaderQaSessions([initialSession]);
      setReaderSelectedQaSessionId(initialSession.id);
      return;
    }

    const selectedExists =
      Boolean(readerSelectedQaSessionId) &&
      (readerQaSessions.some((session) => session.id === readerSelectedQaSessionId) ||
        readerQaGlobalSessions.some((session) => session.id === readerSelectedQaSessionId) ||
        readerQaExternalSessionId === readerSelectedQaSessionId);

    if (!selectedExists) {
      const fallbackId = readerQaSessions[0]?.id ?? readerQaGlobalSessions[0]?.id ?? '';
      if (fallbackId) {
        setReaderSelectedQaSessionId(fallbackId);
      }
    }
  }, [
    activeReaderTabId,
    readerQaExternalSessionId,
    readerQaGlobalSessions,
    readerQaSessions,
    readerSelectedQaSessionId,
    setReaderQaSessions,
    setReaderSelectedQaSessionId,
    settings.uiLanguage,
  ]);

  const handleOpenPreferences = useCallback(() => {
    setPreferredPreferencesSection(undefined);
    setPreferencesOpen(true);
  }, []);

  useEffect(() => {
    const handleOpenPreferencesEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenPreferencesEventDetail>).detail;

      setPreferredPreferencesSection(detail?.section);
      setPreferencesOpen(true);
    };

    window.addEventListener(OPEN_PREFERENCES_EVENT, handleOpenPreferencesEvent);

    return () => {
      window.removeEventListener(OPEN_PREFERENCES_EVENT, handleOpenPreferencesEvent);
    };
  }, []);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? tabs[0],
    [activeTabId, tabs],
  );

  const workspaceItemMap = useMemo(() => {
    const itemMap = new Map<string, WorkspaceItem>();

    const applyItems = (items: WorkspaceItem[]) => {
      for (const item of items) {
        const existingItem = itemMap.get(item.workspaceId);

        if (!existingItem) {
          itemMap.set(item.workspaceId, item);
          continue;
        }

        itemMap.set(item.workspaceId, {
          ...existingItem,
          ...item,
          localPdfPath: mergeLocalPdfPath(existingItem, item),
        });
      }
    };

    // 只合并已打开/已解析的工作区条目；全库文献不再在启动时构造成
    // WorkspaceItem，持久化标签页按 id 懒解析（见下方 effect）。
    applyItems(standaloneItems);
    applyItems(nativeLibraryItems);

    return itemMap;
  }, [nativeLibraryItems, standaloneItems]);

  const allKnownItems = useMemo(
    () => Array.from(workspaceItemMap.values()),
    [workspaceItemMap],
  );

  const readerTabs = useMemo(
    () => tabs.filter((tab): tab is ReaderTab => tab.type === 'reader'),
    [tabs],
  );
  const previousReaderTabsRef = useRef<ReaderTab[]>([]);
  useEffect(() => {
    const currentTabIdSet = new Set(readerTabs.map((tab) => tab.id));
    const currentDocumentIdSet = new Set(readerTabs.map((tab) => tab.documentId));
    const closedTabIds: string[] = [];
    for (const previousTab of previousReaderTabsRef.current) {
      if (!currentTabIdSet.has(previousTab.id)) {
        closedTabIds.push(previousTab.id);
        pinEditor(previousTab.id);
        removeReaderQaTab(previousTab.id);
        removeReaderQaBridge(previousTab.id);
        clearTabHover(previousTab.id);
        if (previousTab.documentId && !currentDocumentIdSet.has(previousTab.documentId)) {
          evictPreparedRagDocumentCache(previousTab.documentId);
        }
      }
    }
    if (closedTabIds.length > 0) {
      setTabByteEstimates((current) => {
        let changed = false;
        const next = { ...current };
        for (const tabId of closedTabIds) {
          if (tabId in next) {
            delete next[tabId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
    }
    previousReaderTabsRef.current = readerTabs;
  }, [pinEditor, readerTabs]);
  const mountedReaderTabIds = useMemo(
    () => chooseMountedReaderTabIds({
      readerTabIds: readerTabs.map((tab) => tab.id),
      activeTabId,
      recentTabIds: recentReaderTabIds,
      // 翻译中与问答生成中的标签都必须保持挂载：切走后任务仍在继续。
      busyTabIds: collectBusyReaderTabIds(
        readerTabs.map((tab) => tab.id),
        readerBridges,
      ),
      tabByteEstimates,
    }),
    [activeTabId, readerBridges, readerTabs, recentReaderTabIds, tabByteEstimates],
  );

  useEffect(() => {
    if (!readerTabs.some((tab) => tab.id === activeTabId)) {
      return;
    }

    setRecentReaderTabIds((current) => [
      activeTabId,
      ...current.filter((id) => id !== activeTabId),
    ].slice(0, 8));
  }, [activeTabId, readerTabs]);

  const selectedLibraryItem = useMemo(() => {
    if (!selectedLibraryItemId) {
      return null;
    }

    return workspaceItemMap.get(selectedLibraryItemId) ?? null;
  }, [selectedLibraryItemId, workspaceItemMap]);

  const activeReaderBridge =
    activeTab?.type === 'reader' ? readerBridges[activeTab.id] ?? null : null;
  const hasActiveAssistantSidebar = useReaderQaBridgeStore((state) =>
    Boolean(workspaceActive && activeReaderTabId && state.bridges[activeReaderTabId]),
  );
  // 浮窗脱离时保持右侧栏挂载，避免卸载摘录/翻译/信息面板并阻断跨文献候选加载。
  const showReaderAssistantSidebar = shouldRenderAssistantSidebar(hasActiveAssistantSidebar);
  showReaderAssistantSidebarRef.current = showReaderAssistantSidebar;

  const {
    findExistingMineruJson,
    generateLibraryPreview,
    handleLibraryPreviewSync,
    itemParseStatusMap,
    libraryPreviewStates,
    libraryTranslationSnapshots,
    loadLibraryPreviewBlocks,
    saveLibraryMineruParseCache,
    setLibraryPreviewStates,
    setLibraryTranslationSnapshots,
    syncLibraryParsedState,
    updateLibraryPreviewOperation,
  } = useReaderLibraryPreview({
    activeTabId: workspaceActive ? activeTabId : null,
    allKnownItems,
    createPaperTaskState,
    l,
    selectedLibraryItem,
    setError,
    setPreferencesOpen,
    setPreferredPreferencesSection,
    setStatusMessage,
    settings,
    summaryModelPreset,
  });

  const {
    batchMineruPaused,
    batchMineruProgress,
    batchMineruRunning,
    batchSummaryPaused,
    batchSummaryProgress,
    batchSummaryRunning,
    handleBatchGenerateSummaries,
    handleBatchMineruParse,
    handleCancelBatchMineru,
    handleCancelBatchSummary,
    handleNativeLibraryGenerateSummary,
    handleNativeLibraryMineruParse,
    handleNativeLibraryTranslate,
    lookupParagraphTranslation,
    handleNativeLibraryTranslatePaperTitle,
    handleBatchTranslatePaperTitles,
    batchTitleTranslationRunning,
    handleBatchExportBib,
    handleOpenNativeLibraryPaper,
    handleOpenStandalonePdf,
    handleSelectMineruCacheDir,
    handleSelectRemotePdfDownloadDir,
    handleListLlmModels,
    handleTestLlmConnection,
    handleToggleBatchMineruPause,
    handleToggleBatchSummaryPause,
    handleWorkspaceItemResolved,
    nativePaperActionStates,
  } = useReaderLibraryActions({
    allKnownItems,
    appWindow,
    configHydrated,
    createPaperTaskState,
    embeddingApiKey,
    findExistingMineruJson,
    generateLibraryPreview,
    itemParseStatusMap,
    l,
    libraryPreviewStates,
    librarySettings,
    loadLibraryPreviewBlocks,
    libraryTranslationSnapshots,
    mineruApiToken,
    onBatchFeedbackAlreadyToasted: markFeedbackAlreadyToasted,
    settings,
    setError,
    setLibraryPreviewStates,
    setLibraryTranslationSnapshots,
    setNativeLibraryItems,
    setPreferencesOpen,
    setPreferredPreferencesSection,
    setSelectedLibraryItemId,
    setStandaloneItems,
    setStatusMessage,
    standaloneItems,
    summaryConfigured,
    syncLibraryParsedState,
    translationModelPreset,
    updateLibraryPreviewOperation,
    updateSetting,
    saveLibraryMineruParseCache,
    openTab,
  });

  /**
   * 全库扫描解析缓存，把指向不存在文件的图片引用重新指向实际存在的 part_N_ 文件。
   *
   * 用于修复历史「拆分合并」产物：图片被重命名成 part_N_ 前缀，但 content_list
   * 里的引用没有同步改写。后端幂等且按 mtime+size 记忆化，可随时重复执行。
   */
  const handleRepairMineruCacheImages = useCallback(async () => {
    if (repairingMineruImagesRef.current) {
      setStatusMessage(
        l('正在检查解析缓存的图片引用，请等待完成。', 'Image reference repair is already running; wait for it to finish.'),
      );
      return;
    }

    const cacheDir = settings.mineruCacheDir.trim();

    if (!cacheDir) {
      const message = l(
        '请先在设置中配置解析缓存目录',
        'Configure the parse cache directory in Settings first',
      );
      setError(message);
      setStatusMessage(message);
      return;
    }

    repairingMineruImagesRef.current = true;
    setError('');
    setStatusMessage(l('正在全库检查解析缓存的图片引用…', 'Checking image references across all parse caches...'));

    try {
      const libraryPapers = await listAllLibraryPapers({
        sortBy: 'updatedAt',
        sortDirection: 'desc',
      });
      const candidatesByWorkspaceId = new Map<string, WorkspaceItem>();
      for (const paper of libraryPapers) {
        const item = createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir);
        if (item) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }
      for (const item of standaloneItems) {
        if (!candidatesByWorkspaceId.has(item.workspaceId)) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }
      for (const item of allKnownItems) {
        if (!candidatesByWorkspaceId.has(item.workspaceId)) {
          candidatesByWorkspaceId.set(item.workspaceId, item);
        }
      }

      const candidates = Array.from(candidatesByWorkspaceId.values());
      const scannedDocuments = candidates.length;

      if (scannedDocuments === 0) {
        setStatusMessage(
          l(
            '图片引用检查完成：共扫描 0 份文献，修复 0 条引用（当前文库没有可扫描的 PDF 文献）',
            'Image reference check finished: scanned 0 documents, fixed 0 references (no scan-eligible PDF documents in the library)',
          ),
        );
        return;
      }

      let fixed = 0;
      let unresolved = 0;
      let changedDocuments = 0;
      let succeededDirectories = 0;
      let failedDirectories = 0;
      let firstErrorMessage = '';
      const seenDirectories = new Set<string>();

      for (const item of candidates) {
        let itemFixed = 0;

        for (const cachePaths of buildMineruCachePathCandidates(cacheDir, item)) {
          if (seenDirectories.has(cachePaths.directory)) continue;
          seenDirectories.add(cachePaths.directory);

          try {
            const report = await repairMineruCacheImages(cachePaths.directory);
            succeededDirectories += 1;

            if (report.fixed > 0) {
              itemFixed += report.fixed;
              fixed += report.fixed;
            }

            unresolved += report.unresolved;
          } catch (directoryError) {
            failedDirectories += 1;
            if (!firstErrorMessage) {
              firstErrorMessage =
                directoryError instanceof Error ? directoryError.message : String(directoryError);
            }
          }
        }

        if (itemFixed > 0) {
          changedDocuments += 1;
        }
      }

      if (succeededDirectories === 0 && failedDirectories > 0) {
        const message = l(
          `图片引用修复失败：共尝试扫描 ${scannedDocuments} 份文献，但缓存目录不可访问（${firstErrorMessage}）`,
          `Image reference repair failed: attempted ${scannedDocuments} document(s), but the cache directory could not be accessed (${firstErrorMessage})`,
        );
        setError(message);
        setStatusMessage(message);
        return;
      }

      const summary = changedDocuments > 0
        ? l(
            `图片引用修复完成：共扫描 ${scannedDocuments} 份文献，修复 ${fixed} 条引用（涉及 ${changedDocuments} 份文献）${unresolved > 0 ? `，仍有 ${unresolved} 条无法定位` : ''}`,
            `Image reference repair finished: scanned ${scannedDocuments} document(s), fixed ${fixed} reference(s) across ${changedDocuments} document(s)${unresolved > 0 ? `, ${unresolved} could not be resolved` : ''}`,
          )
        : l(
            `图片引用检查完成：共扫描 ${scannedDocuments} 份文献，修复 0 条引用${unresolved > 0 ? `，仍有 ${unresolved} 条无法定位` : '（无需修复）'}`,
            `Image reference check finished: scanned ${scannedDocuments} document(s), fixed 0 references${unresolved > 0 ? `, ${unresolved} could not be resolved` : ' (nothing to repair)'}`,
          );

      setStatusMessage(summary);
    } catch (scanError) {
      const message = l(
        `图片引用检查失败：${scanError instanceof Error ? scanError.message : String(scanError)}`,
        `Image reference check failed: ${scanError instanceof Error ? scanError.message : String(scanError)}`,
      );
      setError(message);
      setStatusMessage(message);
    } finally {
      repairingMineruImagesRef.current = false;
    }
  }, [
    allKnownItems,
    l,
    librarySettings?.storageDir,
    setError,
    setStatusMessage,
    settings.mineruCacheDir,
    standaloneItems,
  ]);

  const effectiveItemParseStatusMap = useMemo(() => {
    const merged: Record<string, boolean | undefined> = { ...itemParseStatusMap };
    for (const [paperId, status] of Object.entries(libraryPaperStatuses)) {
      if (status?.mineruParsed) {
        merged[`native-library:${paperId}`] = true;
      }
    }
    return merged;
  }, [itemParseStatusMap, libraryPaperStatuses]);

  const resolveIndexableItemForRag = useCallback(async (documentKey: string) => {
    try {
      const paper = await getLibraryPaper(documentKey);
      return paper ? createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir) : null;
    } catch {
      return null;
    }
  }, [librarySettings?.storageDir]);

  const refreshRagStorageStats = useCallback(async () => {
    try {
      setRagStorageInfo(await ragStorageStats());
    } catch {
      // 存储统计仅用于展示，失败时保留旧值。
    }
  }, []);

  useEffect(() => {
    if (preferencesOpen) {
      void refreshRagStorageStats();
    }
  }, [preferencesOpen, ragLibraryRefreshVersion, refreshRagStorageStats]);

  const handleCompactRagStorage = useCallback(async () => {
    if (ragCompacting) {
      return;
    }

    setRagCompacting(true);

    try {
      const result = await ragCompactStorage();
      setStatusMessage(
        l(
          `索引存储整理完成：${formatFileSize(result.beforeBytes)} → ${formatFileSize(result.afterBytes)}。`,
          `Index storage compacted: ${formatFileSize(result.beforeBytes)} → ${formatFileSize(result.afterBytes)}.`,
        ),
      );
      await refreshRagStorageStats();
    } catch (error) {
      setStatusMessage(
        l(
          `整理索引存储失败：${error instanceof Error ? error.message : String(error)}`,
          `Failed to compact index storage: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    } finally {
      setRagCompacting(false);
    }
  }, [l, ragCompacting, refreshRagStorageStats, setStatusMessage]);

  const {
    ragIndexAvailable,
    ragBadgeByDocumentKey,
    ragStatusByDocumentKey,
    ragIndexOverview,
    ragIndexPaused,
    ragIndexProgress,
    ragIndexRunning,
    ragCheckingParseUpdated,
    ragIndexingDocumentKey,
    handleBatchRagIndex,
    handleCheckParseUpdatedRagIndexes,
    previewBatchRagIndex,
    handleCancelRagIndex,
    handleIndexPaperRag,
    handleToggleRagIndexPause,
  } = useReaderRagIndexActions({
    allKnownItems,
    configHydrated,
    embeddingApiKey,
    findExistingMineruJson,
    libraryItems: ragLibraryItems,
    libraryMineruParsed: ragLibraryMineruParsed,
    resolveIndexableItem: resolveIndexableItemForRag,
    itemParseStatusMap: effectiveItemParseStatusMap,
    l,
    setStatusMessage,
    settings,
  });

  const handleReaderZoteroUserIdChange = useCallback(
    (value: string) => updateReaderSecret('zoteroUserId', value),
    [updateReaderSecret],
  );

  const handleReaderQaActivePresetChange = useCallback(
    (presetId: string) => updateSetting('qaActivePresetId', presetId),
    [updateSetting],
  );

  const handleReaderOpenStandalonePdf = useCallback(() => {
    void handleOpenStandalonePdf();
  }, [handleOpenStandalonePdf]);

  const handleReaderTranslationDisplayModeChange = useCallback(
    (mode: TranslationDisplayMode) => updateSetting('translationDisplayMode', mode),
    [updateSetting],
  );

  const handleReaderFontFamilyChange = useCallback(
    (fontFamily: ReaderFontFamily) => updateSetting('readerFontFamily', fontFamily),
    [updateSetting],
  );

  const translationTargetLanguageLabel = useMemo(
    () => resolveLanguageLabel(settings.uiLanguage, settings.translationTargetLanguage),
    [settings.translationTargetLanguage, settings.uiLanguage],
  );

  const handlePendingNoteAnchorJumpHandled = useCallback((requestId?: string) => {
    setPendingNoteAnchorJump((current) =>
      !requestId || current?.requestId === requestId ? null : current,
    );
  }, []);

  // 持久化标签页按需解析：只对已打开且尚未恢复的 native-library 标签按 id
  // 单条查询，不再在启动时拉取并构造全库 workspaceItemMap。
  useEffect(() => {
    if (!configHydrated) {
      return;
    }

    for (const tab of readerTabs) {
      const workspaceId = tab.documentId;
      if (!workspaceId.startsWith('native-library:')) continue;
      if (workspaceItemMap.has(workspaceId) || resolvedLibraryPaperIdsRef.current.has(workspaceId)) continue;

      resolvedLibraryPaperIdsRef.current.add(workspaceId);
      const paperId = workspaceId.slice('native-library:'.length);
      void readPaperById(paperId)
        .then((paper) => {
          if (!paper) return;
          const item = createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir);
          if (!item) return;
          setNativeLibraryItems((current) => (
            current.some((entry) => entry.workspaceId === item.workspaceId)
              ? current
              : [item, ...current]
          ));
        })
        .catch(() => {
          // 下次依赖变化时允许重试。
          resolvedLibraryPaperIdsRef.current.delete(workspaceId);
        });
    }
  }, [configHydrated, librarySettings?.storageDir, readPaperById, readerTabs, rememberPaper, workspaceItemMap]);

  // 问答范围/笔记引用候选按需加载与变更置脏刷新：不以浮窗脱离为门控，右侧栏打开或浮窗脱离时均可拉取。
  useEffect(() => {
    let debounceTimer: number | undefined;
    const markNoteCandidatesDirty = () => {
      notePaperCandidatesDirtyRef.current = true;
      if (!showReaderAssistantSidebarRef.current) {
        return;
      }
      window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(() => {
        setNotePaperCandidatesRefreshVersion((version) => version + 1);
      }, 200);
    };

    window.addEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_CATEGORIES_UPDATED_EVENT, markNoteCandidatesDirty);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, markNoteCandidatesDirty);
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, markNoteCandidatesDirty);

    return () => {
      window.clearTimeout(debounceTimer);
      window.removeEventListener(LIBRARY_PAPERS_IMPORTED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_CATEGORIES_UPDATED_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, markNoteCandidatesDirty);
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, markNoteCandidatesDirty);
    };
  }, []);

  useEffect(() => {
    if (!showReaderAssistantSidebar || !notePaperCandidatesDirtyRef.current) {
      return undefined;
    }

    const generation = ++notePaperCandidatesGenerationRef.current;
    notePaperCandidatesDirtyRef.current = false;
    let cancelled = false;
    void Promise.all([
      listAllLibraryPapers({ sortBy: 'updatedAt', sortDirection: 'desc' }),
      listLibraryCategories().catch(() => [] as LiteratureCategory[]),
    ])
      .then(([papers, categories]) => {
        if (cancelled || generation !== notePaperCandidatesGenerationRef.current) return;
        setNotePaperCandidates(papers.map(paper => newestPaperSnapshot(latestPapers.current[paper.id], paper)));
        setLibraryCategories(categories);
      })
      .catch(() => {
        if (!cancelled && generation === notePaperCandidatesGenerationRef.current) {
          notePaperCandidatesDirtyRef.current = true;
        }
      });

    return () => {
      cancelled = true;
    };
  }, [notePaperCandidatesRefreshVersion, showReaderAssistantSidebar]);

  const {
    handleDetectLocalZotero,
    handleImportLocalZoteroToNativeLibrary,
    handleReloadLocalZotero,
    handleSelectLocalZoteroDir,
  } = useReaderZoteroSync({
    l,
    zoteroLocalDataDir,
    setZoteroLocalDataDir,
    setLibraryLoading,
    setError,
    setStatusMessage,
    syncNativeLibraryZoteroDir,
  });

  const handleSelectLibraryStorageDir = useCallback(async () => {
    const directory = await selectDirectory(
      l('选择默认文献存储文件夹', 'Select the default paper storage folder'),
    );

    if (!directory) {
      return;
    }

    await updateNativeLibrarySettings(
      { storageDir: directory },
      'reader-library-storage-dir',
    );
  }, [l, updateNativeLibrarySettings]);

  const handleSelectTranslatedPdfStorageDir = useCallback(async () => {
    const directory = await selectDirectory(
      l('选择统一译文 PDF 存放文件夹', 'Select the unified folder for translated PDFs'),
    );

    if (!directory) {
      return;
    }

    await updateNativeLibrarySettings(
      { translatedPdfDir: directory },
      'reader-translated-pdf-dir',
    );
  }, [l, updateNativeLibrarySettings]);

  const handleBridgeStateChange = useCallback((tabId: string, bridge: ReaderTabBridgeState | null) => {
    setReaderBridges((current) => {
      if (!bridge) {
        if (!(tabId in current)) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      }
      if (areReaderTabBridgeStatesEqual(current[tabId], bridge)) return current;
      return { ...current, [tabId]: bridge };
    });
  }, []);

  const anchorJumpGeneration = useRef(0);
  const openNoteAnchorJump = useCallback(
    async (detail: JumpToNoteAnchorEventDetail) => {
      const generation = ++anchorJumpGeneration.current;
      setPendingNoteAnchorJump(null);
      const workspaceId = resolveNoteAnchorWorkspaceId(detail);

      if (!workspaceId) {
        const message = l('该引用没有关联文献，无法定位', 'This reference is not linked to a paper.');
        setError(message);
        setStatusMessage(message);
        return;
      }

      const paperId = workspaceId.slice('native-library:'.length);
      let pendingDetail: JumpToNoteAnchorEventDetail = { ...detail, targetPaperId: workspaceId };
      if (workspaceId.startsWith('native-library:') && detail.jumpSource !== 'agent-rag') {
        try {
          const mapping = await resolvePdfLocator(paperId, detail.noteId, detail.anchorId);
          if (generation !== anchorJumpGeneration.current) return;
          pendingDetail = mapAnchorJump(pendingDetail, mapping);
        } catch {
          if (generation === anchorJumpGeneration.current) {
            setError(l('无法核对引用来源，请重试', 'Could not verify the reference source. Retry the jump.'));
          }
          return;
        }
      }

      const existingItem = workspaceItemMap.get(workspaceId);
      if (existingItem) {
        setSelectedLibraryItemId(existingItem.workspaceId);
        openTab(existingItem.workspaceId, existingItem.title);
        setPendingNoteAnchorJump(pendingDetail);
        return;
      }

      if (!workspaceId.startsWith('native-library:')) {
        const message = l('暂不支持自动打开该引用来源', 'This reference source cannot be opened automatically yet.');
        setError(message);
        setStatusMessage(message);
        return;
      }

      try {
        // 单条查询：不拉取、也不覆盖全库快照，避免 1000 条截断影响窗口外文献。
        const paper = await readPaperById(paperId);
        if (generation !== anchorJumpGeneration.current) return;
        const workspaceItem = paper
          ? createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir)
          : null;

        if (!workspaceItem) {
          const message = l('没有找到该引用对应的可打开 PDF', 'No openable PDF was found for this reference.');
          setError(message);
          setStatusMessage(message);
          return;
        }

        setNativeLibraryItems((current) => [
          workspaceItem,
          ...current.filter((item) => item.workspaceId !== workspaceItem.workspaceId),
        ]);
        setSelectedLibraryItemId(workspaceItem.workspaceId);
        openTab(workspaceItem.workspaceId, workspaceItem.title);
        setPendingNoteAnchorJump(pendingDetail);
      } catch (nextError) {
        if (generation !== anchorJumpGeneration.current) return;
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('打开引用来源失败', 'Failed to open the reference source.');
        setError(message);
        setStatusMessage(message);
      }
    },
    [l, librarySettings?.storageDir, openTab, readPaperById, rememberPaper, setError, setNativeLibraryItems, setSelectedLibraryItemId, setStatusMessage, workspaceItemMap],
  );

  const handleOpenLibraryPaperFromShelf = useCallback(
    (paper: LiteraturePaper) => {
      setAttachmentRequest({ paperId: paper.id });
      handleOpenNativeLibraryPaper(rememberPaper(paper));
    },
    [handleOpenNativeLibraryPaper, rememberPaper],
  );

  const handleNotePaperClick = useCallback(
    async (paperId: string) => {
      const normalizedPaperId = paperId.trim();

      if (!normalizedPaperId) {
        return;
      }

      const openPaper = (paper: LiteraturePaper) => {
        const workspaceItem = createNativeLibraryWorkspaceItem(rememberPaper(paper), librarySettings?.storageDir);

        if (!workspaceItem) {
          const message = l('这篇文献缺少可打开的 PDF 附件', 'This paper has no openable PDF attachment');
          setError(message);
          setStatusMessage(message);
          return false;
        }

        setNativeLibraryItems((current) => [
          workspaceItem,
          ...current.filter((item) => item.workspaceId !== workspaceItem.workspaceId),
        ]);
        setSelectedLibraryItemId(workspaceItem.workspaceId);
        openTab(workspaceItem.workspaceId, workspaceItem.title);
        return true;
      };

      const cachedPaper = notePaperCandidates.find((paper) => paper.id === normalizedPaperId);
      if (cachedPaper && openPaper(cachedPaper)) {
        return;
      }

      try {
        const paper = await readPaperById(normalizedPaperId);

        if (!paper || !openPaper(paper)) {
          const message = l('没有找到该引用对应的文献', 'No paper was found for this reference.');
          setError(message);
          setStatusMessage(message);
        }
      } catch (nextError) {
        const message =
          nextError instanceof Error
            ? nextError.message
            : l('打开引用文献失败', 'Failed to open the referenced paper.');
        setError(message);
        setStatusMessage(message);
      }
    },
    [
      l,
      librarySettings?.storageDir,
      notePaperCandidates,
      openTab,
      readPaperById,
      rememberPaper,
      setError,
      setNativeLibraryItems,
      setSelectedLibraryItemId,
      setStatusMessage,
    ],
  );

  // 阅读器内为当前文献附加翻译版 PDF（retainpdf 输出），附加后同步更新打开的文档与文献库视图
  const handleReaderAttachTranslatedPdf = useCallback(
    async (item: WorkspaceItem): Promise<boolean> => {
      if (item.source !== 'native-library') {
        return false;
      }

      setError('');

      try {
        const source = await selectLocalPdfSource();
        const sourcePath = source?.kind === 'local-path' ? source.path : '';

        if (!sourcePath) {
          return false;
        }
        setTranslatedPdfAttachDraft({ item, sourcePath });
        return true;
      } catch (nextError) {
        const message = nextError instanceof Error
          ? nextError.message
          : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF');
        setError(message);
        setStatusMessage(message);
        return false;
      }
    },
    [
      l,
      setError,
      setStatusMessage,
    ],
  );

  const handleConfirmReaderTranslatedPdfLanguage = useCallback(async (language: string | null) => {
    if (!translatedPdfAttachDraft) return;
    const { item, sourcePath } = translatedPdfAttachDraft;
    try {
      const [originalPages, translatedPages] = await Promise.all([
        item.localPdfPath ? readPdfPageCount(item.localPdfPath) : Promise.resolve(null),
        readPdfPageCount(sourcePath),
      ]);
      if (originalPages && translatedPages && originalPages !== translatedPages) {
        const proceed = await confirmAction({
          title: l('翻译版 PDF 页数与原文不一致', 'Translated PDF page count differs'),
          description: l(
            `翻译版 PDF 页数（${translatedPages} 页）与原版（${originalPages} 页）不一致，对照阅读时页码可能错位。仍要附加吗？`,
            `The translated PDF has ${translatedPages} pages, but the original has ${originalPages}. Page alignment in compare mode may be off. Attach anyway?`,
          ),
        });
        if (!proceed) { setTranslatedPdfAttachDraft(null); return; }
      }
      const { attachmentOutcome, ...updatedPaper } = await addLibraryAttachment({
        paperId: item.itemKey, sourcePath, kind: ATTACHMENT_KIND_TRANSLATED_PDF, language,
      });
      emitNativePaperUpdated(updatedPaper);
      setTranslatedPdfAttachDraft(null);
      setError('');
      if (attachmentOutcome?.status === 'duplicate') {
        const target = updatedPaper.attachments.find(attachment => attachment.id === attachmentOutcome.attachmentId);
        if (target && await confirmAction({
          title: l('这份译版已存在', 'This translated PDF already exists'),
          description: target.fileName,
          confirmLabel: l('设置这份译版的语言', 'Set language for this translated PDF'),
        })) {
          const paper = newestPaperSnapshot(latestPapers.current[updatedPaper.id], updatedPaper);
          setTranslatedLanguageEditRequest({ paper, attachmentId: target.id });
          useTabsStore.getState().setActiveTab(HOME_TAB_ID);
        }
      } else {
        toast({ tone: 'success', message: l('已附加翻译版 PDF', 'Translated PDF attached') });
      }
    } catch (nextError) {
      const message = nextError instanceof Error ? nextError.message : l('附加翻译版 PDF 失败', 'Failed to attach the translated PDF');
      setError(message);
      setStatusMessage(message);
      throw nextError;
    }
  }, [translatedPdfAttachDraft, l, setError, setStatusMessage]);

  // 文献库视图中附加/移除/改名 PDF 后，同步重映射阅读历史并热更新已打开的阅读标签页文档
  useEffect(() => {
    const unsubscribePapers = subscribeNativePaperSnapshots(paperReads, paper => {
      const previous = latestPapers.current[paper.id];
      if (rememberPaper(paper) !== paper) return false;
      const workspaceId = `native-library:${paper.id}`;
      setNotePaperCandidates((current) => (
        current.some(row => row.id === paper.id)
          ? current.map(row => row.id === paper.id ? newestPaperSnapshot(row, paper) : row)
          : current
      ));

      const refreshedItem = createNativeLibraryWorkspaceItem(paper, librarySettings?.storageDir);

      if (previous?.sourceRevision !== paper.sourceRevision ||
          previous?.sourcePaused !== paper.sourcePaused ||
          previous?.primaryAttachmentId !== paper.primaryAttachmentId || !refreshedItem) {
        setLibraryPreviewStates(current => {
          const next = { ...current };
          delete next[workspaceId];
          return next;
        });
        setLibraryTranslationSnapshots(current => {
          const next = { ...current };
          delete next[workspaceId];
          return next;
        });
      }
      const isOpen = useTabsStore.getState().tabs.some(tab => tab.type === 'reader' && tab.documentId === workspaceId);
      if (isOpen && paper.title) {
        useTabsStore.getState().updateReaderTabTitle(workspaceId, paper.title);
      }
      setNativeLibraryItems(current => {
        if (!isOpen && !current.some(item => item.workspaceId === workspaceId)) return current;
        const others = current.filter(item => item.workspaceId !== workspaceId);
        return refreshedItem ? [refreshedItem, ...others] : others;
      });
      setRagLibraryItems(current => {
        if (!current.some(item => item.workspaceId === workspaceId)) return current;
        if (!refreshedItem) {
          return current.filter(item => item.workspaceId !== workspaceId);
        }
        return current.map(item => (item.workspaceId === workspaceId ? refreshedItem : item));
      });
      return true;
    }, (id, paths) => remapPaperHistoryPaths(paths, [`native-library:${id}`]));

    const handleRagMembershipUpdated = (event: Event) => {
      const updates = (event as CustomEvent<LibraryRagMembershipUpdatedDetail>).detail?.updates;
      if (!Array.isArray(updates) || updates.length === 0) return;

      const byPaperId = new Map<string, { enabled: boolean; updatedAt?: number }>();
      for (const update of updates) {
        const paperId = typeof update?.paperId === 'string' ? update.paperId.trim() : '';
        if (!paperId || typeof update.enabled !== 'boolean') continue;
        byPaperId.set(paperId, {
          enabled: update.enabled,
          updatedAt: typeof update.updatedAt === 'number' && Number.isFinite(update.updatedAt)
            ? update.updatedAt
            : undefined,
        });
      }
      if (byPaperId.size === 0) return;

      ragLibraryDirtyRef.current = true;

      let resolvedChanged = false;
      const nextResolved = { ...latestPapers.current };
      for (const [paperId, update] of byPaperId) {
        const existing = nextResolved[paperId];
        if (!existing) continue;
        const nextUpdatedAt = update.updatedAt !== undefined
          ? Math.max(existing.updatedAt, update.updatedAt)
          : existing.updatedAt;
        if (existing.ragEnabled === update.enabled && existing.updatedAt === nextUpdatedAt) continue;
        nextResolved[paperId] = {
          ...existing,
          ragEnabled: update.enabled,
          updatedAt: nextUpdatedAt,
        };
        resolvedChanged = true;
      }
      if (resolvedChanged) {
        latestPapers.current = nextResolved;
        setResolvedLibraryPapers(nextResolved);
      }

      const patchWorkspaceItems = (current: WorkspaceItem[]) => {
        let changed = false;
        const next = current.map((item) => {
          if (item.source !== 'native-library') return item;
          const update = byPaperId.get(item.itemKey);
          if (!update || item.ragEnabled === update.enabled) return item;
          changed = true;
          return { ...item, ragEnabled: update.enabled };
        });
        return changed ? next : current;
      };

      setNativeLibraryItems(patchWorkspaceItems);
      setRagLibraryItems(patchWorkspaceItems);
      setNotePaperCandidates((current) => {
        let changed = false;
        const next = current.map((row) => {
          const update = byPaperId.get(row.id);
          if (!update) return row;
          const nextUpdatedAt = update.updatedAt !== undefined
            ? Math.max(row.updatedAt, update.updatedAt)
            : row.updatedAt;
          if (row.ragEnabled === update.enabled && row.updatedAt === nextUpdatedAt) return row;
          changed = true;
          return { ...row, ragEnabled: update.enabled, updatedAt: nextUpdatedAt };
        });
        return changed ? next : current;
      });
    };

    const handleLibraryPapersDeleted = (event: Event) => {
      const rawIds = (event as CustomEvent<LibraryPapersDeletedDetail>).detail?.paperIds;
      if (!Array.isArray(rawIds) || rawIds.length === 0) return;

      const deletedIds = new Set<string>();
      for (const rawId of rawIds) {
        const id = typeof rawId === 'string' ? rawId.trim().replace(/^native-library:/, '') : '';
        if (id) deletedIds.add(id);
      }
      if (deletedIds.size === 0) return;

      const deletedWorkspaceIds = Array.from(deletedIds, (id) => `native-library:${id}`);
      const deletedWorkspaceIdSet = new Set(deletedWorkspaceIds);

      ragLibraryDirtyRef.current = true;
      for (const workspaceId of deletedWorkspaceIds) {
        resolvedLibraryPaperIdsRef.current.delete(workspaceId);
      }

      let resolvedChanged = false;
      const nextResolved = { ...latestPapers.current };
      for (const id of deletedIds) {
        if (id in nextResolved) {
          delete nextResolved[id];
          resolvedChanged = true;
        }
      }
      if (resolvedChanged) {
        latestPapers.current = nextResolved;
        setResolvedLibraryPapers(nextResolved);
      }

      setNativeLibraryItems((current) => {
        const next = current.filter((item) => !deletedWorkspaceIdSet.has(item.workspaceId));
        return next.length === current.length ? current : next;
      });
      setRagLibraryItems((current) => {
        const next = current.filter((item) => !deletedWorkspaceIdSet.has(item.workspaceId));
        return next.length === current.length ? current : next;
      });
      setNotePaperCandidates((current) => {
        const next = current.filter((row) => !deletedIds.has(row.id));
        return next.length === current.length ? current : next;
      });
      setLibraryPreviewStates((current) => {
        let changed = false;
        const next = { ...current };
        for (const workspaceId of deletedWorkspaceIds) {
          if (workspaceId in next) {
            delete next[workspaceId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setLibraryTranslationSnapshots((current) => {
        let changed = false;
        const next = { ...current };
        for (const workspaceId of deletedWorkspaceIds) {
          if (workspaceId in next) {
            delete next[workspaceId];
            changed = true;
          }
        }
        return changed ? next : current;
      });
      setSelectedLibraryItemId((current) =>
        current && deletedWorkspaceIdSet.has(current) ? null : current,
      );
      useTabsStore.getState().closeReaderTabsByDocumentIds(deletedWorkspaceIds);
    };

    const refreshOpenPapers = () => {
      const ids = new Set(useTabsStore.getState().tabs.flatMap(tab =>
        tab.type === 'reader' && tab.documentId.startsWith('native-library:') ? [tab.documentId] : []));
      for (const id of ids) {
        void paperReads.read(id.slice('native-library:'.length)).then(paper => {
          if (paper) emitNativePaperUpdated(paper);
        }).catch(() => undefined);
      }
    };
    window.addEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, handleRagMembershipUpdated);
    window.addEventListener(LIBRARY_PAPERS_DELETED_EVENT, handleLibraryPapersDeleted);
    window.addEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, refreshOpenPapers);
    return () => {
      window.removeEventListener(LIBRARY_RAG_MEMBERSHIP_UPDATED_EVENT, handleRagMembershipUpdated);
      window.removeEventListener(LIBRARY_PAPERS_DELETED_EVENT, handleLibraryPapersDeleted);
      window.removeEventListener(EXTERNAL_LIBRARY_WRITE_EVENT, refreshOpenPapers);
      unsubscribePapers();
    };
  }, [librarySettings?.storageDir, paperReads, rememberPaper, setLibraryPreviewStates, setLibraryTranslationSnapshots]);

  useEffect(() => {
    const handleOpenStandalonePdfEvent = () => {
      void handleOpenStandalonePdf();
    };
    const handleOpenLibraryPaperEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenLibraryPaperEventDetail>).detail;
      if (!detail?.paperId) {
        return;
      }

      const { paperId, attachmentId } = detail;
      setAttachmentRequest({ paperId, attachmentId });
      void handleNotePaperClick(paperId);
    };
    const handleJumpToNoteAnchorEvent = (event: Event) => {
      const detail = (event as CustomEvent<JumpToNoteAnchorEventDetail>).detail;
      if (!detail?.noteId || !detail.anchorId) {
        return;
      }

      void openNoteAnchorJump(detail);
    };
    const handleOpenGlobalQaSessionEvent = (event: Event) => {
      const detail = (event as CustomEvent<OpenGlobalQaSessionEventDetail>).detail;
      if (!detail?.sessionId || activeReaderTabId) {
        return;
      }
      const targetPaperId = detail.anchorPaperId || detail.paperIds[0];
      if (!targetPaperId) {
        return;
      }
      void handleNotePaperClick(targetPaperId);
    };

    window.addEventListener(OPEN_STANDALONE_PDF_EVENT, handleOpenStandalonePdfEvent);
    window.addEventListener(OPEN_LIBRARY_PAPER_EVENT, handleOpenLibraryPaperEvent);
    window.addEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToNoteAnchorEvent);
    window.addEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQaSessionEvent);

    return () => {
      window.removeEventListener(OPEN_STANDALONE_PDF_EVENT, handleOpenStandalonePdfEvent);
      window.removeEventListener(OPEN_LIBRARY_PAPER_EVENT, handleOpenLibraryPaperEvent);
      window.removeEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToNoteAnchorEvent);
      window.removeEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleOpenGlobalQaSessionEvent);
    };
  }, [activeReaderTabId, handleNotePaperClick, handleOpenStandalonePdf, openNoteAnchorJump]);

  const handleLibraryBatchMineruParse = useCallback(
    (paperIds: string[]) => {
      void handleBatchMineruParse({ paperIds });
    },
    [handleBatchMineruParse],
  );

  const handleLibraryBatchTranslatePaperTitles = useCallback(
    (papers: LiteraturePaper[]) => {
      void handleBatchTranslatePaperTitles(papers);
    },
    [handleBatchTranslatePaperTitles],
  );

  const handleLibraryBatchExportBib = useCallback(
    (papers: LiteraturePaper[], mode: 'merged' | 'separate') => {
      void handleBatchExportBib(papers, mode);
    },
    [handleBatchExportBib],
  );

  const handleLibraryIndexPaperRag = useCallback(
    (paperId: string) => {
      void handleIndexPaperRag(paperId);
    },
    [handleIndexPaperRag],
  );

  const handleLibraryBatchRagIndex = useCallback(
    (options: Parameters<typeof handleBatchRagIndex>[0]) => {
      void handleBatchRagIndex(options);
    },
    [handleBatchRagIndex],
  );

  const readerCallbacks = useMemo(
    () => ({
      onZoteroUserIdChange: handleReaderZoteroUserIdChange,
      onQaActivePresetChange: handleReaderQaActivePresetChange,
      onDocumentResolved: handleWorkspaceItemResolved,
      onLibraryPreviewSync: handleLibraryPreviewSync,
      onOpenPreferences: handleOpenPreferences,
      onOpenStandalonePdf: handleReaderOpenStandalonePdf,
      onAttachTranslatedPdf: handleReaderAttachTranslatedPdf,
      onBridgeStateChange: handleBridgeStateChange,
      onMemoryEstimateChange: handleTabMemoryEstimateChange,
      onTranslationDisplayModeChange: handleReaderTranslationDisplayModeChange,
      onReaderFontFamilyChange: handleReaderFontFamilyChange,
      onNotePaperClick: handleNotePaperClick,
      onPendingNoteAnchorJumpHandled: handlePendingNoteAnchorJumpHandled,
    }),
    [
      handleBridgeStateChange,
      handleLibraryPreviewSync,
      handleNotePaperClick,
      handleOpenPreferences,
      handlePendingNoteAnchorJumpHandled,
      handleReaderAttachTranslatedPdf,
      handleReaderFontFamilyChange,
      handleReaderOpenStandalonePdf,
      handleReaderQaActivePresetChange,
      handleReaderTranslationDisplayModeChange,
      handleReaderZoteroUserIdChange,
      handleTabMemoryEstimateChange,
      handleWorkspaceItemResolved,
    ],
  );

  return (
    <AppLocaleProvider value={settings.uiLanguage}>
      <div className="relative h-full min-h-0 overflow-hidden bg-[var(--pq-bg-secondary)] text-[var(--pq-text)]">
        <div
          className="sr-only"
          role={error ? 'alert' : 'status'}
          aria-live={error ? 'assertive' : 'polite'}
        >
          {error || statusMessage}
        </div>
        <div className="flex h-full min-h-0 flex-col bg-[var(--pq-bg-primary)]">
          <main ref={readerMainRef} className="relative flex min-h-0 flex-1 overflow-hidden">
            <div data-reader-main-content className="relative h-full min-h-0 min-w-0 flex-1 overflow-hidden">
              <div
                className="h-full min-h-0 overflow-hidden"
                hidden={!workspaceActive || activeTabId !== HOME_TAB_ID}
              >
                <LiteratureLibraryView
                  active={workspaceActive && activeTabId === HOME_TAB_ID}
                  onOpenPaper={handleOpenLibraryPaperFromShelf}
                  translatedLanguageEditRequest={translatedLanguageEditRequest}
                  onTranslatedLanguageEditHandled={clearTranslatedLanguageEdit}
                  mineruCacheDir={settings.mineruCacheDir}
                  autoLoadSiblingJson={settings.autoLoadSiblingJson}
                  showReadingHeatmap={settings.showLibraryReadingHeatmap}
                  onRunMineruParse={handleNativeLibraryMineruParse}
                  lookupParagraphTranslation={lookupParagraphTranslation}
                  onTranslatePaper={handleNativeLibraryTranslate}
                  onTranslatePaperTitle={handleNativeLibraryTranslatePaperTitle}
                  onGenerateSummary={handleNativeLibraryGenerateSummary}
                  onBatchMineruParse={handleLibraryBatchMineruParse}
                  batchMineruRunning={batchMineruRunning}
                  onBatchTranslatePaperTitles={handleLibraryBatchTranslatePaperTitles}
                  batchTitleTranslationRunning={batchTitleTranslationRunning}
                  onBatchExportBib={handleLibraryBatchExportBib}
                  paperActionStates={nativePaperActionStates}
                  metadataLlmPreset={summaryModelPreset ?? translationModelPreset}
                  ragIndexAvailable={ragIndexAvailable}
                  ragBadgeByDocumentKey={ragBadgeByDocumentKey}
                  ragStatusEntriesByDocumentKey={ragStatusByDocumentKey}
                  ragIndexingDocumentKey={ragIndexingDocumentKey}
                  onIndexPaperRag={handleLibraryIndexPaperRag}
                  onBatchRagIndex={handleLibraryBatchRagIndex}
                  onPreviewBatchRagIndex={previewBatchRagIndex}
                  ragIndexRunning={ragIndexRunning}
                  ragIndexPaused={ragIndexPaused}
                  ragIndexProgress={ragIndexProgress}
                  onToggleRagIndexPause={handleToggleRagIndexPause}
                  onCancelRagIndex={handleCancelRagIndex}
                  onPaperStatusesChange={setLibraryPaperStatuses}
                />
              </div>

              {readerTabs.map((tab) => {
              const currentItem = workspaceItemMap.get(tab.documentId);
              const pinnedEditor = pinnedEditors[tab.id];
              const item = currentItem ?? pinnedEditor;

              if (!item) {
                const paperId = tab.documentId.replace(/^native-library:/, '');
                if (!resolvedLibraryPapers[paperId]) return null;
                return (
                  <div key={tab.id} hidden={tab.id !== activeTabId} className="p-4 text-sm text-[var(--pq-text-muted)]" role="status">
                    {l('暂无可用 PDF，请在文献详情中添加或重新定位附件', 'Add or relocate a PDF in paper details')}
                  </div>
                );
              }

              const mounted = Boolean(pinnedEditor) || mountedReaderTabIds.includes(tab.id);

              return (
                <div key={tab.id} className="h-full min-h-0 overflow-hidden" hidden={tab.id !== activeTabId}>
                  {mounted ? (
                  <DocumentReaderTab
                    tabId={tab.id}
                    document={item}
                    pinnedEditor={pinnedEditor}
                    removed={!currentItem}
                    onPinEditor={pinEditor}
                    attachmentRequest={attachmentRequest?.paperId === item.itemKey ? attachmentRequest : undefined}
                    isActive={workspaceActive && tab.id === activeTabId}
                    settings={settings}
                    readerApiConfig={readerSecrets}
                    zoteroLocalDataDir={zoteroLocalDataDir}
                    readerCallbacks={readerCallbacks}
                    pendingNoteAnchorJump={
                      isNoteAnchorJumpForWorkspace(pendingNoteAnchorJump, item.workspaceId)
                        ? pendingNoteAnchorJump
                        : null
                    }
                    translationTargetLanguageLabel={translationTargetLanguageLabel}
                    notePaperCandidates={notePaperCandidates}
                    libraryCategories={libraryCategories}
                    ragBadgeByDocumentKey={ragBadgeByDocumentKey}
                    loadLibraryPreviewBlocks={loadLibraryPreviewBlocks}
                    translationSnapshot={libraryTranslationSnapshots[item.workspaceId] ?? null}
                    libraryPreviewSummary={libraryPreviewStates[item.workspaceId]?.summary ?? null}
                    overviewPaper={item.source === 'native-library' ? resolvedLibraryPapers[item.itemKey] : undefined}
                    libraryStorageDir={librarySettings?.storageDir}
                  />
                  ) : null}
                </div>
              );
              })}
            </div>

            <ActiveAssistantSidebar
              tabId={activeReaderTabId}
              workspaceActive={workspaceActive}
              readerMainRef={readerMainRef}
              l={l}
              onDetach={activeReaderBridge?.onDetachAssistant}
              onAttachBack={activeReaderBridge?.onAttachAssistant}
            />
          </main>
        </div>

        <ReaderPreferencesWindow
          open={preferencesOpen}
          onClose={() => setPreferencesOpen(false)}
          preferredSection={preferredPreferencesSection}
          settingsState={{
            settings,
            onSettingChange: updateSetting,
            onRepairMineruCacheImages: () => void handleRepairMineruCacheImages(),
            onSelectMineruCacheDir: () => handleSelectMineruCacheDir(),
            onSelectRemotePdfDownloadDir: () => void handleSelectRemotePdfDownloadDir(),
          }}
          libraryContext={{
            librarySettings,
            zoteroLocalDataDir,
            openAlexApiKey: readerSecrets.openAlexApiKey ?? '',
            onOpenAlexApiKeyChange: (value) => updateReaderSecret('openAlexApiKey', value),
            zoteroApiKey,
            zoteroUserId,
            libraryLoading,
            onNativeLibrarySettingsChange: (patch) => void updateNativeLibrarySettings(patch),
            onSelectLibraryStorageDir: () => handleSelectLibraryStorageDir(),
            onSelectTranslatedPdfStorageDir: () => handleSelectTranslatedPdfStorageDir(),
            onZoteroLocalDataDirChange: setZoteroLocalDataDir,
            onZoteroApiKeyChange: (value) => updateReaderSecret('zoteroApiKey', value),
            onZoteroUserIdChange: (value) => updateReaderSecret('zoteroUserId', value),
            onDetectLocalZotero: () => void handleDetectLocalZotero(),
            onSelectLocalZoteroDir: () => void handleSelectLocalZoteroDir(),
            onReloadLocalZotero: () => void handleReloadLocalZotero(),
            onImportLocalZotero: () => void handleImportLocalZoteroToNativeLibrary(),
            onEnrichAllLibraryMetadata: emitLibraryMetadataEnrichRequest,
          }}
          modelSettings={{
            mineruApiToken,
            summaryApiKey,
            embeddingApiKey,
            qaModelPresets,
            onMineruApiTokenChange: (value) => updateReaderSecret('mineruApiToken', value),
            onSummaryApiKeyChange: (value) => updateReaderSecret('summaryApiKey', value),
            onEmbeddingApiKeyChange: (value) => updateReaderSecret('embeddingApiKey', value),
            onListLlmModels: handleListLlmModels,
            onTestLlmConnection: handleTestLlmConnection,
            onQaModelPresetAdd: addQaModelPreset,
            onQaModelPresetRemove: removeQaModelPreset,
            onQaModelPresetChange: updateQaModelPreset,
          }}
          translationState={{
            retainPdfCredentials: readerSecrets,
            onRetainPdfCredentialChange: updateReaderSecret,
            translationApiKey,
            translating: activeReaderBridge?.translating ?? false,
            translatedCount: activeReaderBridge?.translatedCount ?? 0,
            onTranslationApiKeyChange: (value) => updateReaderSecret('translationApiKey', value),
            onTranslate: activeReaderBridge?.onTranslate,
            onCancelTranslate: activeReaderBridge?.onCancelTranslate,
            onClearTranslations: activeReaderBridge?.onClearTranslations,
          }}
          batchActions={{
            onBatchMineruParse: () => void handleBatchMineruParse(),
            onBatchGenerateSummaries: () => void handleBatchGenerateSummaries(),
            onToggleBatchMineruPause: handleToggleBatchMineruPause,
            onCancelBatchMineru: handleCancelBatchMineru,
            onToggleBatchSummaryPause: handleToggleBatchSummaryPause,
            onCancelBatchSummary: handleCancelBatchSummary,
            batchMineruRunning,
            batchSummaryRunning,
            batchMineruPaused,
            batchSummaryPaused,
            batchMineruProgress,
            batchSummaryProgress,
          }}
          ragState={{
            ragIndexAvailable,
            ragIndexOverview,
            ragIndexPaused,
            ragIndexProgress,
            ragIndexRunning,
            ragCheckingParseUpdated,
            ragStorageStats: ragStorageInfo,
            ragCompacting,
            onBatchRagIndex: (options) => void handleBatchRagIndex(options),
            onCheckParseUpdatedRagIndexes: () => void handleCheckParseUpdatedRagIndexes(),
            onCompactRagStorage: () => void handleCompactRagStorage(),
            onToggleRagIndexPause: handleToggleRagIndexPause,
            onCancelRagIndex: handleCancelRagIndex,
          }}
        />
        {translatedPdfAttachDraft ? <TranslatedPdfLanguageConfirmDialog
          paperTitle={translatedPdfAttachDraft.item.title}
          fileName={translatedPdfAttachDraft.sourcePath.split(/[\\/]/).pop() ?? translatedPdfAttachDraft.sourcePath}
          defaultLanguage={settings.translationTargetLanguage}
          onClose={() => setTranslatedPdfAttachDraft(null)}
          onConfirm={handleConfirmReaderTranslatedPdfLanguage}
        /> : null}
      </div>
    </AppLocaleProvider>
  );
}

export default Reader;
