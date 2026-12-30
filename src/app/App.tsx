import { Button } from '../ui/button';
import { Component, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import {
  FilePlus2,
  GitBranch,
  Library,
  Monitor,
  Minus,
  Moon,
  NotebookText,
  Settings2,
  Square,
  Sun,
  X,
  type LucideIcon,
} from 'lucide-react';
import Reader from '../features/reader/Reader';
import TabBar from '../components/tabs/TabBar';
import { perfMark, perfMeasure } from '../utils/perfTrace';
import {
  emitNoteChanged,
  emitOpenPreferences,
  emitOpenStandalonePdf,
  JUMP_TO_NOTE_ANCHOR_EVENT,
  OPEN_GLOBAL_QA_SESSION_EVENT,
  OPEN_GRAPH_FOCUS_EVENT,
  OPEN_LIBRARY_PAPER_EVENT,
  UI_LANGUAGE_CHANGED_EVENT,
} from './appEvents';
import { PAPERQUAY_ICON_URL } from './appIcon';
import { AppLocaleProvider, applyDocumentLanguage, useLocaleText } from '../i18n/uiLanguage';
import { getCurrentWindow } from '../platform/electron/window';
import { useThemeStore } from '../stores/useThemeStore';
import { HOME_TAB_ID, useTabsStore } from '../stores/useTabsStore';
import { useNotesStore } from '../stores/useNotesStore';
import { Toaster, toast } from '../ui/toast';
import { TaskCenter } from '../ui/taskCenter';
import { ConfirmHost } from '../ui/confirmHost';
import { CommandPalette } from '../ui/commandPalette';
import { registerCommands, useGlobalShortcuts } from '../ui/commands';
import { useWorkspaceRestore, type AppWorkspaceKey } from './useWorkspaceRestore';
import { startExternalWriteBridge } from '../services/externalWrite';
import {
  EXTERNAL_NOTE_WRITE_SOURCE_ID,
  useExternalNoteSyncBridge,
} from '../features/notes/useExternalNoteSyncBridge';
import { cleanupRetiredAgentLocalState } from '../services/retiredAgentCleanup';
import { ensureQaSessionsMigratedToSqlite } from '../services/qaSessions';
import { getAppSettingsSnapshot } from './settings/appSettingsCache';
import { useAppSettingsSnapshot } from './settings/useAppSettings';
import { loadSettings } from '../features/reader/readerShared';
import { shouldRunVaultAutoSync } from '../features/notes/notesQuickWins';
import {
  buildVaultSyncDeferredMessage,
  buildVaultSyncMessage,
  noteErrorCode,
  noteErrorMessage,
} from '../features/notes/notesText';
import {
  cancelNotesVaultAutoSync,
  getNotesVaultSettings,
  syncNotesVaultNow,
  type NotesVaultSyncStats,
} from '../services/notes';

export const VAULT_AUTO_SYNC_CONFLICTS_EVENT = 'paperquay:vault-auto-sync-conflicts';

type UiLanguage = 'zh-CN' | 'en-US';

interface AppWorkspaceItem {
  key: AppWorkspaceKey;
  icon: LucideIcon;
  labelZh: string;
  labelEn: string;
}

const SETTINGS_STORAGE_KEY = 'paper-reader-settings-v3';

const workspaces: AppWorkspaceItem[] = [
  { key: 'library', icon: Library, labelZh: '\u6587\u5e93', labelEn: 'Library' },
  { key: 'graph', icon: GitBranch, labelZh: '知识图谱', labelEn: 'Knowledge Graph' },
  { key: 'notes', icon: NotebookText, labelZh: '\u7b14\u8bb0', labelEn: 'Notes' },
];

// S1\uff1aNotes / Graph \u6539\u4e3a\u5de5\u4f5c\u533a\u7ea7\u61d2\u52a0\u8f7d\u3002Reader\uff08\u6587\u5e93\uff09\u4fdd\u6301\u540c\u6b65\u5bfc\u5165\u2014\u2014
// \u5b83\u662f\u9ed8\u8ba4\u5de5\u4f5c\u533a\uff0c\u4e5f\u8d1f\u8d23\u8bbe\u7f6e hydration \u4e0e\u8de8\u5de5\u4f5c\u533a\u4e8b\u4ef6\u3002
const loadNotesWorkspace = () =>
  import('../features/notes/NotesWorkspace').then((module) => ({ default: module.NotesWorkspace }));
const loadGraphWorkspace = () =>
  import('../features/graph/KnowledgeGraphWorkspace').then((module) => ({ default: module.default }));

const LazyNotesWorkspace = lazy(() => {
  perfMark('workspace:notes:start');
  return loadNotesWorkspace().then((module) => {
    perfMeasure('workspace:notes:loaded', 'workspace:notes:start');
    return module;
  });
});
const LazyGraphWorkspace = lazy(() => {
  perfMark('workspace:graph:start');
  return loadGraphWorkspace().then((module) => {
    perfMeasure('workspace:graph:loaded', 'workspace:graph:start');
    return module;
  });
});

interface WorkspaceErrorBoundaryProps {
  children: ReactNode;
  name: string;
  uiLanguage: UiLanguage;
  resetKey: string;
}

interface WorkspaceErrorBoundaryState {
  error: Error | null;
}

class WorkspaceErrorBoundary extends Component<WorkspaceErrorBoundaryProps, WorkspaceErrorBoundaryState> {
  state: WorkspaceErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): WorkspaceErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[paperquay] ${this.props.name} workspace crashed`, error, info);
  }

  componentDidUpdate(previousProps: WorkspaceErrorBoundaryProps) {
    if (previousProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      const isEnglish = this.props.uiLanguage === 'en-US';
      return (
        <div className="flex h-full min-h-0 items-center justify-center rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-6">
          <div className="max-w-xl rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface)] p-4 shadow-[var(--pq-shadow-soft)]">
            <div className="text-sm font-semibold text-[var(--pq-text)]">
              {isEnglish
                ? `${this.props.name} workspace failed to load`
                : `${this.props.name}工作区加载失败`}
            </div>
            <pre className="mt-3 max-h-44 overflow-auto whitespace-pre-wrap rounded-[var(--pq-radius-sm)] bg-[var(--pq-bg-secondary)] p-3 text-xs leading-5 text-[var(--pq-text-muted)]">
              {this.state.error.message}
            </pre>
            <Button
              className="mt-3"
              onClick={() => this.setState({ error: null })}
            >
              {isEnglish ? 'Reload workspace' : '重新加载工作区'}
            </Button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

function loadUiLanguage(): UiLanguage {
  try {
    const snapshot = getAppSettingsSnapshot();
    if (snapshot) {
      return snapshot.settings.uiLanguage === 'en-US' ? 'en-US' : 'zh-CN';
    }

    const rawValue = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    const parsed = rawValue ? JSON.parse(rawValue) : null;
    return parsed?.uiLanguage === 'en-US' ? 'en-US' : 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

/**
 * S9：顶层笔记 Vault 定时自动同步宿主，与 `mountNotes` 懒加载解耦。
 * 放在 `<AppLocaleProvider>` 内挂载，未打开“笔记”工作区时依然按计划运行。
 */
function AppVaultAutoSyncHost() {
  const l = useLocaleText();
  const appSettings = useAppSettingsSnapshot();
  const legacySettings = useMemo(() => (appSettings ? null : loadSettings()), [appSettings]);
  const enabled = appSettings
    ? appSettings.settings.notesVaultAutoSyncEnabled
    : Boolean(legacySettings?.notesVaultAutoSyncEnabled);
  const intervalMinutes = appSettings
    ? appSettings.settings.notesVaultAutoSyncIntervalMinutes
    : (legacySettings?.notesVaultAutoSyncIntervalMinutes ?? 30);
  const lastRunAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) return undefined;

    let cancelled = false;
    let pausedForUnauthorizedKey: string | null = null;

    const runVaultSync = async () => {
      let currentVaultKey: string | null = null;
      try {
        const vault = await getNotesVaultSettings();
        if (!vault.dir) {
          pausedForUnauthorizedKey = null;
          return;
        }
        currentVaultKey = `${vault.dir}\0${vault.updatedAtMs ?? 0}`;
        if (pausedForUnauthorizedKey === currentVaultKey) return;
        if (!shouldRunVaultAutoSync({
          now: Date.now(),
          lastRunAt: lastRunAtRef.current,
          intervalMinutes,
        })) return;
        lastRunAtRef.current = Date.now();
        const stats = await syncNotesVaultNow({ background: true });
        if (!cancelled && stats?.conflicts) {
          toast.error(buildVaultSyncMessage(stats, l));
          window.dispatchEvent(
            new CustomEvent<NotesVaultSyncStats>(VAULT_AUTO_SYNC_CONFLICTS_EVENT, { detail: stats }),
          );
        }
        if (!cancelled && stats?.removalConfirmationRequired) {
          toast(buildVaultSyncDeferredMessage(stats, stats.pendingRemovals ?? 0, l));
        }
        pausedForUnauthorizedKey = null;
        if (!cancelled) {
          const notesStore = useNotesStore.getState();
          await notesStore.loadNotes();
          await notesStore.refreshTags();
          emitNoteChanged({
            action: 'updated',
            noteId: 'folder:vault-auto-sync',
            sourceId: EXTERNAL_NOTE_WRITE_SOURCE_ID,
          });
        }
      } catch (error) {
        if (noteErrorCode(error) === 'NOTE_VAULT_UNAUTHORIZED' && currentVaultKey) {
          pausedForUnauthorizedKey = currentVaultKey;
        }
        if (!cancelled) toast.error(noteErrorMessage(error, l));
      }
    };

    const timer = window.setInterval(() => void runVaultSync(), intervalMinutes * 60_000);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
      void cancelNotesVaultAutoSync();
    };
  }, [enabled, intervalMinutes, l]);

  return null;
}

function isMacPlatform() {
  const bridgePlatform = window.paperquay?.platform;

  if (bridgePlatform) {
    return bridgePlatform === 'darwin';
  }

  return /Mac|Macintosh/i.test(`${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
}

function App() {
  const appWindow = getCurrentWindow();
  const isMac = isMacPlatform();
  const tabs = useTabsStore((state) => state.tabs);
  const activeTabId = useTabsStore((state) => state.activeTabId);
  const closeTab = useTabsStore((state) => state.closeTab);
  const reorderTab = useTabsStore((state) => state.reorderTab);
  const setActiveTab = useTabsStore((state) => state.setActiveTab);
  const openNotesTab = useTabsStore((state) => state.openNotesTab);
  const openGraphTab = useTabsStore((state) => state.openGraphTab);
  const [uiLanguage, setUiLanguage] = useState<UiLanguage>(loadUiLanguage);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const { mode: themeMode, setMode: setThemeMode } = useThemeStore();
  const isEnglish = uiLanguage === 'en-US';
  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId) ?? tabs[0],
    [activeTabId, tabs],
  );
  const activeWorkspace: AppWorkspaceKey =
    activeTab?.type === 'graph'
      ? 'graph'
      : activeTab?.type === 'notes' || activeTab?.type === 'note'
        ? 'notes'
        : 'library';
  const activeWorkspaceItem = workspaces.find((workspace) => workspace.key === activeWorkspace) ?? workspaces[0];
  const reading = activeTab?.type === 'reader';
  const activeWorkspaceLabel = reading ? (isEnglish ? 'Reader' : '阅读') : isEnglish ? activeWorkspaceItem.labelEn : activeWorkspaceItem.labelZh;

  // S1：首次进入后保持挂载（工作区内部状态、cytoscape 实例与笔记编辑器不能因切换而重置）。
  const [visitedWorkspaces, setVisitedWorkspaces] = useState<ReadonlySet<AppWorkspaceKey>>(() => new Set());

  useEffect(() => {
    setVisitedWorkspaces((previous) => {
      if (previous.has(activeWorkspace)) return previous;
      const next = new Set(previous);
      next.add(activeWorkspace);
      return next;
    });
  }, [activeWorkspace]);

  const mountNotes = activeWorkspace === 'notes' || visitedWorkspaces.has('notes');
  const mountGraph = activeWorkspace === 'graph' || visitedWorkspaces.has('graph');

  useWorkspaceRestore(activeWorkspace, openNotesTab, openGraphTab);

  useEffect(() => {
    const cleanup = cleanupRetiredAgentLocalState();
    if (cleanup.removed) {
      console.info('[paperquay] Removed the retired agent history from local storage.', cleanup.byteLength);
    }
    void ensureQaSessionsMigratedToSqlite()
      .then((migration) => {
        if (migration.available && !migration.alreadyDone && migration.sourceCount > 0) {
          console.info('[paperquay] Migrated legacy QA sessions to SQLite.', {
            sourceCount: migration.sourceCount,
            importedCount: migration.importedCount,
            updatedCount: migration.updatedCount,
            skippedCount: migration.skippedCount,
          });
        }
      })
      .catch((error) => {
        console.warn('[paperquay] Legacy QA session migration to SQLite will retry later.', error);
      });
  }, []);

  useEffect(() => startExternalWriteBridge(), []);
  useExternalNoteSyncBridge();

  // “在图中查看”：切换图谱工作区；图谱自身监听同一事件并设置局部中心。
  useEffect(() => {
    const handle = () => openGraphTab();
    window.addEventListener(OPEN_GRAPH_FOCUS_EVENT, handle);
    return () => window.removeEventListener(OPEN_GRAPH_FOCUS_EVENT, handle);
  }, [openGraphTab]);

  useEffect(() => {
    applyDocumentLanguage(uiLanguage);
  }, [uiLanguage]);

  useEffect(() => {
    const handleLanguageChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ language?: UiLanguage }>).detail;
      setUiLanguage(detail?.language === 'en-US' ? 'en-US' : 'zh-CN');
    };

    window.addEventListener(UI_LANGUAGE_CHANGED_EVENT, handleLanguageChanged);
    return () => {
      window.removeEventListener(UI_LANGUAGE_CHANGED_EVENT, handleLanguageChanged);
    };
  }, []);

  const dispatchReaderAction = useCallback((action: () => void) => {
    setActiveTab(HOME_TAB_ID);
    window.setTimeout(action, 0);
  }, [setActiveTab]);

  const handleOpenStandalonePdf = useCallback(() => {
    dispatchReaderAction(emitOpenStandalonePdf);
  }, [dispatchReaderAction]);

  useEffect(() => {
    const handleJumpToReader = () => {
      window.setTimeout(() => {
        const { activeTabId: nextActiveTabId, tabs: nextTabs } = useTabsStore.getState();
        const nextActiveTab = nextTabs.find((tab) => tab.id === nextActiveTabId);

        if (!nextActiveTab || nextActiveTab.type === 'notes' || nextActiveTab.type === 'note' || nextActiveTab.type === 'graph') {
          setActiveTab(HOME_TAB_ID);
        }
      }, 0);
    };

    window.addEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToReader);
    window.addEventListener(OPEN_LIBRARY_PAPER_EVENT, handleJumpToReader);
    window.addEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleJumpToReader);
    return () => {
      window.removeEventListener(JUMP_TO_NOTE_ANCHOR_EVENT, handleJumpToReader);
      window.removeEventListener(OPEN_LIBRARY_PAPER_EVENT, handleJumpToReader);
      window.removeEventListener(OPEN_GLOBAL_QA_SESSION_EVENT, handleJumpToReader);
    };
  }, [setActiveTab]);

  const handleOpenPreferences = useCallback(() => {
    // D4：全应用收敛为单一设置窗口（ReaderPreferencesWindow），通过 Portal 覆盖在任意工作区上方；
    // 从笔记或图谱工作区进入时默认定位到「常规」（含界面语言与笔记/Vault 设置）。
    if (activeWorkspace === 'notes' || activeWorkspace === 'graph') {
      emitOpenPreferences('general');
      return;
    }

    emitOpenPreferences();
  }, [activeWorkspace]);

  const handleCycleThemeMode = useCallback(() => {
    const nextMode = themeMode === 'light' ? 'dark' : themeMode === 'dark' ? 'system' : 'light';
    setThemeMode(nextMode);
  }, [setThemeMode, themeMode]);

  // 全局命令与快捷键：App 层统一注册导航类动作，feature 层可按需追加。
  useEffect(() => {
    return registerCommands([
      {
        id: 'nav.library',
        title: isEnglish ? 'Go to Library' : '切换到文库',
        group: isEnglish ? 'Navigation' : '导航',
        keywords: ['library', 'papers', 'wenku'],
        run: () => setActiveTab(HOME_TAB_ID),
      },
      {
        id: 'nav.notes',
        title: isEnglish ? 'Go to Notes' : '切换到笔记',
        group: isEnglish ? 'Navigation' : '导航',
        keywords: ['notes', 'biji'],
        run: () => openNotesTab(),
      },
      {
        id: 'nav.graph',
        title: isEnglish ? 'Go to Knowledge Graph' : '切换到知识图谱',
        group: isEnglish ? 'Navigation' : '导航',
        keywords: ['graph', 'tuopu'],
        run: () => openGraphTab(),
      },
      {
        id: 'tab.close',
        title: isEnglish ? 'Close current tab' : '关闭当前标签',
        group: isEnglish ? 'Tabs' : '标签',
        shortcut: 'mod+w',
        run: () => {
          const { activeTabId: current, tabs: currentTabs } = useTabsStore.getState();
          const tab = currentTabs.find((item) => item.id === current);

          // 文库标签是常驻首页，不允许关闭。
          if (!tab || tab.type === 'library') return;
          closeTab(tab.id);
        },
      },
      {
        id: 'app.settings',
        title: isEnglish ? 'Open Settings' : '打开设置',
        group: isEnglish ? 'App' : '应用',
        shortcut: 'mod+,',
        keywords: ['settings', 'shezhi', 'preferences'],
        run: () => handleOpenPreferences(),
      },
      {
        id: 'app.toggle-theme',
        title: isEnglish ? 'Toggle theme' : '切换浅色/深色主题',
        group: isEnglish ? 'App' : '应用',
        keywords: ['theme', 'dark', 'light', 'zhuti'],
        run: () => handleCycleThemeMode(),
      },
      {
        id: 'app.open-pdf',
        title: isEnglish ? 'Open a PDF' : '打开 PDF 文件',
        group: isEnglish ? 'App' : '应用',
        keywords: ['pdf', 'open', 'import'],
        run: () => handleOpenStandalonePdf(),
      },
    ]);
  }, [
    closeTab,
    handleCycleThemeMode,
    handleOpenPreferences,
    handleOpenStandalonePdf,
    isEnglish,
    openGraphTab,
    openNotesTab,
    setActiveTab,
  ]);

  useGlobalShortcuts({
    onCommandPalette: () => setCommandPaletteOpen((value) => !value),
  });

  const handleWindowMinimize = () => {
    void appWindow.minimize().catch(console.error);
  };

  const handleWindowToggleMaximize = () => {
    void appWindow.toggleMaximize().catch(console.error);
  };

  const handleWindowClose = () => {
    void appWindow.close().catch(console.error);
  };

  const themeTitle = themeMode === 'light'
    ? (isEnglish ? 'Light theme · Switch to dark' : '浅色主题 · 切换为深色')
    : themeMode === 'dark'
      ? (isEnglish ? 'Dark theme · Follow system' : '深色主题 · 切换为跟随系统')
      : (isEnglish ? 'System theme · Switch to light' : '跟随系统 · 切换为浅色');
  const openPdfLabel = isEnglish ? 'Open PDF' : '\u6253\u5f00 PDF';
  const settingsLabel = isEnglish ? 'Settings' : '\u8bbe\u7f6e';
  const minimizeWindowLabel = isEnglish ? 'Minimize window' : '\u6700\u5c0f\u5316\u7a97\u53e3';
  const minimizeLabel = isEnglish ? 'Minimize' : '\u6700\u5c0f\u5316';
  const maximizeWindowLabel = isEnglish ? 'Maximize or restore window' : '\u6700\u5927\u5316\u6216\u8fd8\u539f\u7a97\u53e3';
  const maximizeLabel = isEnglish ? 'Maximize / Restore' : '\u6700\u5927\u5316 / \u8fd8\u539f';
  const closeWindowLabel = isEnglish ? 'Close window' : '\u5173\u95ed\u7a97\u53e3';
  const closeLabel = isEnglish ? 'Close' : '\u5173\u95ed';

  return (
    <AppLocaleProvider value={uiLanguage}>
      <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--pq-bg)] text-[var(--pq-text)] antialiased">
        <header className={['pq-titlebar flex h-10 shrink-0 items-center pr-0', isMac ? 'pl-[82px]' : 'pl-3'].join(' ')}>
          {!isMac ? (
            <div
              className="flex min-w-0 items-center gap-2"
              data-window-drag-region
              onDoubleClick={handleWindowToggleMaximize}
            >
              <div className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)] ring-1 ring-[var(--pq-border)]">
                <img
                  src={PAPERQUAY_ICON_URL}
                  alt="PaperQuay"
                  className="h-full w-full object-cover"
                  draggable={false}
                />
              </div>
              <div className="truncate text-[13px] font-semibold tracking-normal text-[var(--pq-text)]">
                PaperQuay
              </div>
              <div className="hidden h-4 w-px bg-[var(--pq-border)] sm:block" />
              <div className="pq-tab-surface hidden h-6 items-center px-2.5 text-xs font-medium text-[var(--pq-text-muted)] sm:flex">
                {activeWorkspaceLabel}
              </div>
            </div>
          ) : null}

          <div
            className="mx-3 min-w-8 flex-1 self-stretch"
            data-window-drag-region
            onDoubleClick={isMac ? undefined : handleWindowToggleMaximize}
          />

          <div className="flex h-full items-center">
            <button
              type="button"
              onClick={handleOpenStandalonePdf}
              className="pq-icon-button h-8 w-8 cursor-default"
              title={openPdfLabel}
              aria-label={openPdfLabel}
            >
              <FilePlus2 className="h-4 w-4" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={handleOpenPreferences}
              className="pq-icon-button h-8 w-8 cursor-default"
              title={settingsLabel}
              aria-label={settingsLabel}
            >
              <Settings2 className="h-4 w-4" strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={handleCycleThemeMode}
              className="pq-icon-button h-8 w-8 cursor-default"
              title={themeTitle}
              aria-label={themeTitle}
            >
              {themeMode === 'dark' ? (
                <Moon className="h-4 w-4" strokeWidth={1.8} />
              ) : themeMode === 'system' ? (
                <Monitor className="h-4 w-4" strokeWidth={1.8} />
              ) : (
                <Sun className="h-4 w-4" strokeWidth={1.8} />
              )}
            </button>
            {!isMac ? (
              <div className="ml-1 flex h-full items-center border-l border-[var(--pq-border)]">
                <button
                  type="button"
                  onClick={handleWindowMinimize}
                  className="pq-icon-button h-full w-11 cursor-default rounded-none"
                  aria-label={minimizeWindowLabel}
                  title={minimizeLabel}
                >
                  <Minus className="h-4 w-4" strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  onClick={handleWindowToggleMaximize}
                  className="pq-icon-button h-full w-11 cursor-default rounded-none"
                  aria-label={maximizeWindowLabel}
                  title={maximizeLabel}
                >
                  <Square className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
                <button
                  type="button"
                  onClick={handleWindowClose}
                  className="inline-flex h-full w-11 cursor-default items-center justify-center text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-window-close-bg)] hover:text-[var(--pq-window-close-text)]"
                  aria-label={closeWindowLabel}
                  title={closeLabel}
                >
                  <X className="h-4 w-4" strokeWidth={1.9} />
                </button>
              </div>
            ) : null}
          </div>
        </header>

        <TabBar
          tabs={tabs}
          activeTabId={activeTabId}
          onSelect={setActiveTab}
          onClose={closeTab}
          onReorder={reorderTab}
        />

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="pq-app-rail z-10 flex w-[52px] shrink-0 flex-col items-center py-2.5">
            <nav className="flex flex-1 flex-col items-center gap-2">
              {workspaces.map((workspace) => {
                const Icon = workspace.icon;
                const active = workspace.key === activeWorkspace && !reading;
                const label = isEnglish ? workspace.labelEn : workspace.labelZh;

                return (
                  <button
                    key={workspace.key}
                    type="button"
                    onClick={() => {
                      if (workspace.key === 'library') {
                        setActiveTab(HOME_TAB_ID);
                        return;
                      }

                      if (workspace.key === 'graph') {
                        openGraphTab();
                        return;
                      }

                      openNotesTab();
                    }}
                    title={label}
                    aria-label={label}
                    aria-current={active ? 'page' : undefined}
                    className={[
                      'pq-nav-item relative h-9 w-9 cursor-default',
                      active ? 'active' : '',
                    ].join(' ')}
                  >
                    {active ? (
                      <span className="absolute -left-[8px] h-4 w-0.5 rounded-r-full bg-[var(--pq-accent)]" />
                    ) : null}
                    <Icon className="h-[18px] w-[18px]" strokeWidth={1.9} />
                  </button>
                );
              })}
            </nav>
          </aside>

          <main className="min-w-0 flex-1 overflow-hidden p-1.5">
            <div
              id="pq-workspace-panel-library"
              role="tabpanel"
              aria-labelledby={activeWorkspace === 'library' ? `pq-tab-${activeTabId}` : undefined}
              className="h-full min-h-0 overflow-hidden"
              hidden={activeWorkspace !== 'library'}
            >
              <WorkspaceErrorBoundary
                name={isEnglish ? 'Library' : '文库'}
                uiLanguage={uiLanguage}
                resetKey={activeWorkspace}
              >
                <Reader workspaceActive={activeWorkspace === 'library'} />
              </WorkspaceErrorBoundary>
            </div>

            <div
              id="pq-workspace-panel-notes"
              role="tabpanel"
              aria-labelledby={activeWorkspace === 'notes' ? `pq-tab-${activeTabId}` : undefined}
              className="h-full min-h-0 overflow-hidden rounded-[var(--pq-radius-md)]"
              hidden={activeWorkspace !== 'notes'}
            >
              <WorkspaceErrorBoundary
                name={isEnglish ? 'Notes' : '笔记'}
                uiLanguage={uiLanguage}
                resetKey={activeWorkspace}
              >
                {mountNotes ? (
                  <Suspense fallback={null}>
                    <LazyNotesWorkspace workspaceActive={activeWorkspace === 'notes'} />
                  </Suspense>
                ) : null}
              </WorkspaceErrorBoundary>
            </div>

            <div
              id="pq-workspace-panel-graph"
              role="tabpanel"
              aria-labelledby={activeWorkspace === 'graph' ? `pq-tab-${activeTabId}` : undefined}
              className="h-full min-h-0 overflow-hidden rounded-[var(--pq-radius-md)]"
              hidden={activeWorkspace !== 'graph'}
            >
              <WorkspaceErrorBoundary
                name={isEnglish ? 'Graph' : '图谱'}
                uiLanguage={uiLanguage}
                resetKey={activeWorkspace}
              >
                {mountGraph ? (
                  <Suspense fallback={null}>
                    <LazyGraphWorkspace workspaceActive={activeWorkspace === 'graph'} />
                  </Suspense>
                ) : null}
              </WorkspaceErrorBoundary>
            </div>
          </main>
        </div>

        <Toaster />
        <AppVaultAutoSyncHost />
        <TaskCenter />
        <ConfirmHost />
        <CommandPalette open={commandPaletteOpen} onClose={() => setCommandPaletteOpen(false)} />
      </div>
    </AppLocaleProvider>
  );
}

export default App;
