import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCurrentWindow } from '../../platform/electron/window';
import { OPEN_PREFERENCES_EVENT, type OpenPreferencesEventDetail } from '../../app/appEvents';
import { selectDirectory } from '../../services/desktop';
import { evictPreparedRagDocumentCache } from '../../services/localRag';
import { AppLocaleProvider } from '../../i18n/uiLanguage';
import { getHomeTabTitle, HOME_TAB_ID, type ReaderTab, useTabsStore } from '../../stores/useTabsStore';
import { createQaSession, type ReaderTabBridgeState } from './documentReaderShared';
import type { LiteraturePaper, LiteraturePaperTaskKind, LiteraturePaperTaskState } from '../../types/library';
import type { DocumentChatSession, ReaderFontFamily, TranslationDisplayMode, WorkspaceItem } from '../../types/reader';
import DocumentReaderTab from './DocumentReaderTab';
import { chooseMountedReaderTabIds, collectBusyReaderTabIds } from './readerResourceBudget';
import { canSeedInitialQaSession } from './readerQaSessionLifecycle';
import { shouldRenderAssistantSidebar } from './readerDetachedSidebar';
import LiteratureLibraryView from '../literature/LiteratureLibraryView';
import TranslatedPdfLanguageConfirmDialog from '../literature/components/TranslatedPdfLanguageConfirmDialog';
import { emitLibraryMetadataEnrichRequest } from '../literature/libraryEvents';
import ReaderPreferencesWindow from './ReaderPreferencesWindow';
import { useReaderLibraryActions } from './useReaderLibraryActions';
import { useReaderLibraryPreview } from './useReaderLibraryPreview';
import { useReaderSettings } from './useReaderSettings';
import { useReaderZoteroSync } from './useReaderZoteroSync';
import { buildPaperTaskState as buildLocalizedPaperTaskState } from './paperTaskState';
import { clearTabHover } from '../../stores/useReaderHoverStore';
import { removeReaderQaBridge, useReaderQaBridgeStore } from '../../stores/useReaderQaBridgeStore';
import { createReaderQaTabActions, removeReaderQaTab, useReaderQaStore } from '../../stores/useReaderQaStore';
import { mergeLocalPdfPath, resolveLanguageLabel, type PreferencesSectionKey } from './readerShared';
import { ActiveAssistantSidebar } from './ActiveAssistantSidebar';
import { useReaderFeedbackState, useReaderToastFeedback } from './hooks/useReaderToastFeedback';
import { useReaderRagCatalog } from './hooks/useReaderRagCatalog';
import { useReaderLibrarySync } from './hooks/useReaderLibrarySync';
import { isNoteAnchorJumpForWorkspace, useReaderNavigationAndAttach } from './hooks/useReaderNavigationAndAttach';

const EMPTY_READER_QA_SESSIONS: DocumentChatSession[] = [];

interface ReaderProps {
  workspaceActive?: boolean;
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

function Reader({ workspaceActive = true }: ReaderProps) {
  const appWindow = getCurrentWindow();
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const openTab = useTabsStore((state) => state.openTab);
  const setHomeTabTitle = useTabsStore((state) => state.setHomeTabTitle);

  const feedback = useReaderFeedbackState();
  const { setError, setStatusMessage, markFeedbackAlreadyToasted, error, statusMessage } = feedback;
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

  useReaderToastFeedback(feedback, configLoadError);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [preferredPreferencesSection, setPreferredPreferencesSection] = useState<PreferencesSectionKey | undefined>(undefined);
  const readerMainRef = useRef<HTMLDivElement | null>(null);

  const [standaloneItems, setStandaloneItems] = useState<WorkspaceItem[]>([]);
  const [nativeLibraryItems, setNativeLibraryItems] = useState<WorkspaceItem[]>([]);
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

  const {
    setRagLibraryItems, ragLibraryDirtyRef, handleIndexPaperRag, handleBatchRagIndex,
    ragIndexAvailable, ragBadgeByDocumentKey, ragStatusByDocumentKey, ragIndexingDocumentKey,
    previewBatchRagIndex, ragIndexRunning, ragIndexPaused, ragIndexProgress,
    handleToggleRagIndexPause, handleCancelRagIndex, setLibraryPaperStatuses,
    handleRepairMineruCacheImages, ragIndexOverview, ragCheckingParseUpdated, ragStorageInfo,
    ragCompacting, handleCheckParseUpdatedRagIndexes, handleCompactRagStorage,
  } = useReaderRagCatalog({
    preferencesOpen, configHydrated, librarySettings, settings, setStatusMessage, l, setError,
    standaloneItems, allKnownItems, itemParseStatusMap, embeddingApiKey, findExistingMineruJson,
  });

  const {
    readPaperById, rememberPaper, notePaperCandidates, latestPapers, resolvedLibraryPapers,
    libraryCategories,
  } = useReaderLibrarySync({
    showReaderAssistantSidebar, configHydrated, readerTabs, workspaceItemMap, librarySettings,
    setNativeLibraryItems, setLibraryPreviewStates, setLibraryTranslationSnapshots,
    setRagLibraryItems, ragLibraryDirtyRef, setSelectedLibraryItemId,
  });

  const {
    handleReaderAttachTranslatedPdf, handleNotePaperClick, handlePendingNoteAnchorJumpHandled,
    handleOpenLibraryPaperFromShelf, translatedLanguageEditRequest, clearTranslatedLanguageEdit,
    attachmentRequest, handleAttachmentRequestHandled, pendingNoteAnchorJump,
    translatedPdfAttachDraft, setTranslatedPdfAttachDraft, handleConfirmReaderTranslatedPdfLanguage,
  } = useReaderNavigationAndAttach({
    l, setError, setStatusMessage, workspaceItemMap, setSelectedLibraryItemId, openTab,
    readPaperById, rememberPaper, librarySettings, setNativeLibraryItems,
    handleOpenNativeLibraryPaper, notePaperCandidates, latestPapers, handleOpenStandalonePdf,
    activeReaderTabId,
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
                    onAttachmentRequestHandled={handleAttachmentRequestHandled}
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
