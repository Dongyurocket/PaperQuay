import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BookOpenText,
  Archive,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  Languages,
  Library,
  Loader2,
  RefreshCw,
  Settings2,
  Sparkles,
  Wrench,
} from 'lucide-react';
import clsx from 'clsx';

import { getPathAuthorizationStatus, openExternalUrl } from '../../services/desktop';
import { formatFileSize } from '../../utils/files';
import type {
  PathAuthorizationStatus,
  PathAuthorizationStatusEntry,
} from '../../services/desktop';
import { testRagEmbeddingEndpoint } from '../../services/rag';
import { resolveSummaryOutputLanguage } from '../../services/summarySource';
import type { LibraryImportMode, LibrarySettings } from '../../types/library';
import type { ReaderSettings } from '../../types/reader';
import {
  DEFAULT_QA_QUICK_TEMPLATES,
  buildLanguageOptions,
  buildMineruLanguageOptions,
  buildQaSourceOptions,
  buildRagSourceOptions,
  buildSummaryLanguageOptions,
  buildSummarySourceOptions,
  clampBatchConcurrency,
  parseMineruTokens,
  resolveModelPreset,
  type PreferencesSectionKey,
} from './readerShared';
import {
  BatchProgressCard,
  SettingsField,
  SettingsInput,
  SettingsSelect,
  SettingsTextarea,
  ToggleRow,
} from '../../app/settings/settingsPrimitives';
import { BackupTransferSection } from '../../app/settings/BackupTransferSection';
import { ReaderPreferencesModelsSection } from './readerPreferencesModelsSection';
import { McpSettingsSection } from '../../app/settings/McpSettingsSection';
import { UpdateSettingsSection } from '../../app/settings/UpdateSettingsSection';
import type {
  ReaderPreferencesLocalizer,
  ReaderPreferencesSectionDescriptor,
  ReaderPreferencesWindowProps,
} from './readerPreferencesTypes';

interface ReaderPreferencesContentProps
  extends Pick<
    ReaderPreferencesWindowProps,
    | 'settings'
    | 'librarySettings'
    | 'zoteroLocalDataDir'
    | 'mineruApiToken'
    | 'embeddingApiKey'
    | 'qaModelPresets'
    | 'zoteroApiKey'
    | 'zoteroUserId'
    | 'libraryLoading'
    | 'translating'
    | 'onSettingChange'
    | 'onNativeLibrarySettingsChange'
    | 'onSelectLibraryStorageDir'
    | 'onSelectTranslatedPdfStorageDir'
    | 'onZoteroLocalDataDirChange'
    | 'onMineruApiTokenChange'
    | 'onRepairMineruCacheImages'
    | 'onEmbeddingApiKeyChange'
    | 'onZoteroApiKeyChange'
    | 'onZoteroUserIdChange'
    | 'onDetectLocalZotero'
    | 'onSelectLocalZoteroDir'
    | 'onReloadLocalZotero'
    | 'onImportLocalZotero'
    | 'onEnrichAllLibraryMetadata'
    | 'onSelectMineruCacheDir'
    | 'onSelectRemotePdfDownloadDir'
    | 'onListLlmModels'
    | 'onTestLlmConnection'
    | 'onQaModelPresetAdd'
    | 'onQaModelPresetRemove'
    | 'onQaModelPresetChange'
    | 'onTranslate'
    | 'onCancelTranslate'
    | 'onClearTranslations'
    | 'onBatchMineruParse'
    | 'onBatchGenerateSummaries'
    | 'onToggleBatchMineruPause'
    | 'onCancelBatchMineru'
    | 'onToggleBatchSummaryPause'
    | 'onCancelBatchSummary'
    | 'batchMineruRunning'
    | 'batchSummaryRunning'
    | 'batchMineruPaused'
    | 'batchSummaryPaused'
    | 'batchMineruProgress'
    | 'batchSummaryProgress'
    | 'ragIndexAvailable'
    | 'ragIndexOverview'
    | 'ragIndexPaused'
    | 'ragIndexProgress'
    | 'ragIndexRunning'
    | 'ragStorageStats'
    | 'ragCompacting'
    | 'onBatchRagIndex'
    | 'onToggleRagIndexPause'
    | 'onCancelRagIndex'
    | 'onCompactRagStorage'
  > {
  activeSection: PreferencesSectionKey;
  l: ReaderPreferencesLocalizer;
}

const DEFAULT_LIBRARY_SETTINGS: LibrarySettings = {
  storageDir: '',
  zoteroLocalDataDir: '',
  importMode: 'copy',
  autoRenameFiles: true,
  fileNamingRule: '{author}_{year}_{title}',
  createCategoryFolders: false,
  folderWatchEnabled: false,
  preserveOriginalPath: true,
  openAlexEnabled: true,
  openAlexApiKey: '',
  openAlexMailto: '',
};

type AuthorizationWarningStatus = PathAuthorizationStatusEntry | null | undefined;
type AuthorizationField = 'storageDir' | 'translatedPdfDir' | 'mineruCacheDir';

/** 默认目录由应用按需创建；只有显式配置的目录缺失时才提示重新选择。 */
function shouldWarnAboutPath(status: AuthorizationWarningStatus): status is PathAuthorizationStatusEntry {
  if (!status || !status.path) return false;
  if (!status.authorized) return true;
  return status.reason !== 'default' && !status.exists;
}

/**
 * 升级后自定义 MinerU/译版目录没有授权记录时的提示。
 * 重新选择走既有 select_directory（主进程会登记读写授权），成功后写回设置。
 */
function PathAuthorizationWarning({
  status,
  error,
  disabled = false,
  l,
  onSelect,
}: {
  status: AuthorizationWarningStatus;
  error?: string;
  disabled?: boolean;
  l: ReaderPreferencesLocalizer;
  onSelect: () => void;
}) {
  if (!shouldWarnAboutPath(status) && !error) return null;

  return (
    <div
      role="alert"
      className="mt-2 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {status && !status.authorized
            ? l(
                '该目录尚未获得授权，解析或保存会失败。请重新选择目录以授权。',
                'This folder is not authorized yet; parsing or saving will fail. Select it again to grant access.',
              )
            : l('该目录不存在。请重新选择目录。', 'This folder does not exist. Select it again.')}
        </span>
        <button
          type="button"
          onClick={onSelect}
          disabled={disabled}
          className="rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2.5 py-1.5 text-xs font-medium text-[var(--pq-text)] transition hover:bg-[var(--pq-hover)] disabled:opacity-60"
        >
          <FolderOpen className="mr-1.5 inline h-3.5 w-3.5" strokeWidth={1.8} />
          {l('重新选择目录', 'Select Directory Again')}
        </button>
      </div>
      {error ? <p className="mt-1 text-[11px]">{error}</p> : null}
    </div>
  );
}

export function buildReaderPreferencesSections(
  l: ReaderPreferencesLocalizer,
): ReaderPreferencesSectionDescriptor[] {
  return [
    {
      key: 'general',
      title: l('通用', 'General'),
      description: l(
        '语言、主题和基础应用行为',
        'Language, theme, and basic application behavior',
      ),
      icon: <Settings2 className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'library',
      title: l('文库与 Zotero', 'Library & Zotero'),
      description: l('Zotero、本地路径和 PDF 来源', 'Zotero, local paths, and PDF sources'),
      icon: <Library className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'reading',
      title: l('阅读显示', 'Reader Display'),
      description: l(
        '联动、滚动、布局和结构块显示',
        'Linking, scrolling, layout, and block display',
      ),
      icon: <BookOpenText className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'mineru',
      title: l('文档解析', 'Document Parsing'),
      description: l(
        '识别引擎、API Key、缓存、自动解析和批量任务',
        'Engine, API keys, cache, auto parse, and batch jobs',
      ),
      icon: <Database className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'backup',
      title: l('备份与迁移', 'Backup & Transfer'),
      description: l(
        '导出加密备份包、迁移数据或回滚到导入前版本',
        'Export encrypted backups, migrate data, or roll back to a previous version',
      ),
      icon: <Archive className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'translation',
      title: l('翻译', 'Translation'),
      description: l(
        '全文翻译、划词翻译、语言和吞吐',
        'Full translation, selection translation, languages, and throughput',
      ),
      icon: <Sparkles className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'models',
      title: l('AI 模型', 'AI Models'),
      description: l(
        '模型预设、功能绑定和 Embedding',
        'Model presets, role bindings, and embedding',
      ),
      icon: <Sparkles className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'summaryQa',
      title: l('概览与问答', 'Overview & QA'),
      description: l(
        '概览输入、批量概览和问答上下文',
        'Overview input, batch overview, and QA context',
      ),
      icon: <Database className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'mcp',
      title: l('MCP 服务', 'MCP Service'),
      description: l(
        '安装版知识库服务路径与外部 Agent 配置',
        'Installed knowledge service path and external agent config',
      ),
      icon: <Wrench className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'updates',
      title: l('软件更新', 'Software Updates'),
      description: l(
        '检查 GitHub 发布版本并安装更新',
        'Check GitHub releases and install updates',
      ),
      icon: <RefreshCw className="h-4 w-4" strokeWidth={1.8} />,
    },
  ];
}

export function ReaderPreferencesContent({
  activeSection,
  l,
  settings,
  librarySettings,
  zoteroLocalDataDir,
  mineruApiToken,
  embeddingApiKey,
  qaModelPresets,
  zoteroApiKey,
  zoteroUserId,
  libraryLoading,
  translating = false,
  onSettingChange,
  onNativeLibrarySettingsChange,
  onSelectLibraryStorageDir,
  onSelectTranslatedPdfStorageDir,
  onZoteroLocalDataDirChange,
  onMineruApiTokenChange,
  onRepairMineruCacheImages,
  onEmbeddingApiKeyChange,
  onZoteroApiKeyChange,
  onZoteroUserIdChange,
  onDetectLocalZotero,
  onSelectLocalZoteroDir,
  onReloadLocalZotero,
  onImportLocalZotero,
  onEnrichAllLibraryMetadata,
  onSelectMineruCacheDir,
  onSelectRemotePdfDownloadDir,
  onListLlmModels,
  onTestLlmConnection,
  onQaModelPresetAdd,
  onQaModelPresetRemove,
  onQaModelPresetChange,
  onTranslate,
  onCancelTranslate,
  onClearTranslations,
  onBatchMineruParse,
  onBatchGenerateSummaries,
  onToggleBatchMineruPause,
  onCancelBatchMineru,
  onToggleBatchSummaryPause,
  onCancelBatchSummary,
  batchMineruRunning = false,
  batchSummaryRunning = false,
  batchMineruPaused = false,
  batchSummaryPaused = false,
  batchMineruProgress,
  batchSummaryProgress,
  ragIndexAvailable = false,
  ragIndexOverview,
  ragIndexPaused = false,
  ragIndexProgress,
  ragIndexRunning = false,
  ragStorageStats,
  ragCompacting = false,
  onBatchRagIndex,
  onToggleRagIndexPause,
  onCancelRagIndex,
  onCompactRagStorage,
}: ReaderPreferencesContentProps) {
  const languageOptions = buildLanguageOptions(settings.uiLanguage);
  const mineruLanguageOptions = buildMineruLanguageOptions(settings.uiLanguage);
  const summaryLanguageOptions = buildSummaryLanguageOptions(settings.uiLanguage);
  const summarySourceOptions = buildSummarySourceOptions(settings.uiLanguage);
  const qaSourceOptions = buildQaSourceOptions(settings.uiLanguage);
  const ragSourceOptions = buildRagSourceOptions(settings.uiLanguage);
  const resolvedSummaryLanguage = resolveSummaryOutputLanguage(settings);
  const activeSummaryPreset = resolveModelPreset(
    qaModelPresets,
    settings.summaryModelPresetId,
  );
  const canTriggerTranslate = Boolean(onTranslate);
  const canCancelTranslate = Boolean(onCancelTranslate);
  const canClearTranslations = Boolean(onClearTranslations);
  const activeLibrarySettings = librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
  const updateLibrarySetting = <Key extends keyof LibrarySettings>(
    key: Key,
    value: LibrarySettings[Key],
  ) => {
    onNativeLibrarySettingsChange({ [key]: value } as Partial<LibrarySettings>);
  };

  const [authorizationStatus, setAuthorizationStatus] = useState<PathAuthorizationStatus | null>(null);
  const [authorizationError, setAuthorizationError] = useState<{
    field: AuthorizationField;
    message: string;
  } | null>(null);
  const authorizationRequestRef = useRef(0);

  const refreshAuthorizationStatus = useCallback(async () => {
    const requestId = authorizationRequestRef.current + 1;
    authorizationRequestRef.current = requestId;

    try {
      const nextStatus = await getPathAuthorizationStatus();
      // 只接受最后一次请求的结果，避免旧的查询覆盖重新授权后的状态。
      if (requestId === authorizationRequestRef.current) {
        setAuthorizationStatus(nextStatus);
      }
    } catch {
      if (requestId === authorizationRequestRef.current) {
        // 状态查询只用于提示；失败时保持安静，重新选择目录本身会显式报错。
        setAuthorizationStatus(null);
      }
    }
  }, []);

  useEffect(() => {
    if (activeSection !== 'library' && activeSection !== 'mineru') return;

    void refreshAuthorizationStatus();
  }, [
    activeSection,
    refreshAuthorizationStatus,
    settings.mineruCacheDir,
    activeLibrarySettings.storageDir,
    activeLibrarySettings.translatedPdfDir,
  ]);

  const selectDirectoryAndRefresh = useCallback(async (
    action: () => void | Promise<void>,
    field: AuthorizationField,
  ) => {
    setAuthorizationError(null);

    try {
      await action();
    } catch (nextError) {
      setAuthorizationError({
        field,
        message: nextError instanceof Error
          ? nextError.message
          : l('重新选择目录失败', 'Failed to select the directory'),
      });
    } finally {
      await refreshAuthorizationStatus();
    }
  }, [l, refreshAuthorizationStatus]);

  const [embeddingTestState, setEmbeddingTestState] = useState<{
    status: 'idle' | 'testing' | 'ok' | 'fail';
    message: string;
  }>({ status: 'idle', message: '' });
  const [showMineruTokens, setShowMineruTokens] = useState(false);
  const mineruTokens = parseMineruTokens(mineruApiToken);
  const embeddingConfigured = Boolean(
    settings.embeddingBaseUrl.trim() && settings.embeddingModel.trim() && embeddingApiKey.trim(),
  );
  const handleTestEmbeddingConnection = async () => {
    setEmbeddingTestState({
      status: 'testing',
      message: l('正在测试 Embedding 接口连接…', 'Testing the embedding endpoint...'),
    });

    try {
      const result = await testRagEmbeddingEndpoint({
        baseUrl: settings.embeddingBaseUrl,
        apiKey: embeddingApiKey.trim(),
        model: settings.embeddingModel,
        dimensions: settings.embeddingDimensions,
        timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
      });

      setEmbeddingTestState({
        status: result.ok ? 'ok' : 'fail',
        message: result.ok
          ? l(
            `连接成功：${result.model} 返回 ${result.dimensions} 维向量，耗时 ${result.latencyMs}ms。`,
            `Connected: ${result.model} returned a ${result.dimensions}-dim vector in ${result.latencyMs}ms.`,
          )
          : l('接口已响应，但未返回有效向量。', 'The endpoint responded without a valid vector.'),
      });
    } catch (testError) {
      const rawMessage = testError instanceof Error ? testError.message : String(testError);
      const is404 = /\b404\b/.test(rawMessage);

      setEmbeddingTestState({
        status: 'fail',
        message: is404
          ? l(
            `连接失败：${rawMessage}。该服务没有 /v1/embeddings 端点——请改用提供 embeddings 接口的服务（例如 OpenAI text-embedding-3-small、硅基流动 bge-m3），不要直接填 chat 模型地址。`,
            `Failed: ${rawMessage}. This provider has no /v1/embeddings endpoint — switch to a service that offers embeddings (e.g. OpenAI text-embedding-3-small or bge-m3) instead of a chat model endpoint.`,
          )
          : l(`连接失败：${rawMessage}`, `Failed: ${rawMessage}`),
      });
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      {activeSection === 'general' ? (
        <>
          <SettingsField
            label={l('软件语言', 'Software Language')}
            description={l(
              '切换后，主界面与设置界面会同步切换中英文。',
              'Switch the main interface and settings between Chinese and English.',
            )}
          >
            <SettingsSelect
              value={settings.uiLanguage}
              onChange={(event) =>
                onSettingChange('uiLanguage', event.target.value as ReaderSettings['uiLanguage'])
              }
            >
              <option value="zh-CN">简体中文</option>
              <option value="en-US">English</option>
            </SettingsSelect>
          </SettingsField>
          <SettingsField
            label={l('笔记与 Vault', 'Notes & Vault')}
            description={l(
              '同步只由手动触发；开启后每 15–60 分钟自动检查并同步一次，不使用操作系统文件监听。',
              'Sync runs only when triggered manually; when enabled, it checks every 15–60 minutes without OS file watching.',
            )}
          >
            <ToggleRow
              title={l('定时自动同步 Vault', 'Schedule Vault Sync')}
              description={l('每 15–60 分钟检查并同步一次，不使用操作系统文件监听。', 'Sync every 15–60 minutes without an OS file watcher.')}
              checked={settings.notesVaultAutoSyncEnabled}
              onChange={(checked) => onSettingChange('notesVaultAutoSyncEnabled', checked)}
            />
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('同步间隔', 'Sync interval')}
                </span>
                <span className="flex items-center rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 focus-within:border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] dark:border-white/10 dark:bg-[var(--pq-surface-2)]">
                  <input
                    type="number"
                    min={15}
                    max={60}
                    step={5}
                    value={settings.notesVaultAutoSyncIntervalMinutes}
                    onChange={(event) =>
                      onSettingChange('notesVaultAutoSyncIntervalMinutes', Number(event.target.value))
                    }
                    className="min-w-0 flex-1 appearance-none bg-transparent py-2.5 text-sm text-[var(--pq-text)] outline-none [&::-webkit-inner-spin-button]:hidden [&::-webkit-outer-spin-button]:hidden dark:text-[var(--pq-text)]"
                  />
                  <span className="shrink-0 pl-1 text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
                    {l('分钟', 'min')}
                  </span>
                </span>
              </label>
              <label className="block">
                <span className="mb-1.5 block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('引用格式', 'Citation style')}
                </span>
                <SettingsSelect
                  value={settings.noteCitationStyle}
                  onChange={(event) =>
                    onSettingChange('noteCitationStyle', event.target.value as ReaderSettings['noteCitationStyle'])
                  }
                >
                  <option value="gbt7714">GB/T 7714</option>
                  <option value="apa7">APA 7</option>
                  <option value="ieee">IEEE</option>
                </SettingsSelect>
              </label>
            </div>
          </SettingsField>
        </>
      ) : null}

      {activeSection === 'library' ? (
        <>
          <SettingsField
            label={l('默认文献存储文件夹', 'Default paper storage folder')}
            description={l(
              '复制或移动导入 PDF 时，文件会进入这个文件夹；保留原路径模式不会复制文件。',
              'When import mode is copy or move, PDFs are placed here. Keep-path mode does not copy files.',
            )}
          >
            <SettingsInput
              value={activeLibrarySettings.storageDir}
              onChange={(event) => updateLibrarySetting('storageDir', event.target.value)}
              placeholder={l('选择一个用于集中管理 PDF 的本地文件夹', 'Choose a local folder for managed PDFs')}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void selectDirectoryAndRefresh(onSelectLibraryStorageDir, 'storageDir')}
                disabled={libraryLoading}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60 dark:border-white/10 dark:bg-[var(--pq-surface-2)] dark:text-[var(--pq-text)] dark:hover:bg-[var(--pq-hover)]"
              >
                <FolderOpen className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {l('选择目录', 'Select Directory')}
              </button>
              <button
                type="button"
                onClick={onEnrichAllLibraryMetadata}
                disabled={libraryLoading}
                className="rounded-xl bg-[var(--pq-accent-button-bg)] px-3 py-2 text-sm font-medium text-[var(--pq-accent-button-text)] transition hover:bg-[var(--pq-accent-button-bg-hover)] disabled:opacity-60 dark:bg-[var(--pq-accent-button-bg)] dark:text-[var(--pq-accent-button-text)]"
              >
                <Database className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {l('解析全部元数据', 'Parse All Metadata')}
              </button>
            </div>
            <PathAuthorizationWarning
              status={authorizationStatus?.storageDir}
              error={authorizationError?.field === 'storageDir' ? authorizationError.message : undefined}
              disabled={libraryLoading}
              l={l}
              onSelect={() => void selectDirectoryAndRefresh(onSelectLibraryStorageDir, 'storageDir')}
            />
          </SettingsField>

          <SettingsField
            label={l('统一译文 PDF 存放文件夹', 'Unified translated PDF folder')}
            description={l(
              '附加的翻译版 PDF 会集中复制到此文件夹管理；留空时默认存放于文献库目录下的 translated-pdfs 文件夹。',
              'Attached translated PDFs are centralized in this folder; leaves empty to use <library storage>/translated-pdfs by default.',
            )}
          >
            <SettingsInput
              value={activeLibrarySettings.translatedPdfDir ?? ''}
              onChange={(event) => updateLibrarySetting('translatedPdfDir', event.target.value)}
              placeholder={l('留空默认保存在 <文献库目录>/translated-pdfs', 'Leave empty to use <library storage>/translated-pdfs by default')}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void selectDirectoryAndRefresh(onSelectTranslatedPdfStorageDir, 'translatedPdfDir')}
                disabled={libraryLoading}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60 dark:border-white/10 dark:bg-[var(--pq-surface-2)] dark:text-[var(--pq-text)] dark:hover:bg-[var(--pq-hover)]"
              >
                <FolderOpen className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {l('选择目录', 'Select Directory')}
              </button>
              {activeLibrarySettings.translatedPdfDir ? (
                <button
                  type="button"
                  onClick={() => updateLibrarySetting('translatedPdfDir', '')}
                  disabled={libraryLoading}
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60 dark:border-white/10 dark:bg-[var(--pq-surface-2)] dark:text-[var(--pq-text-muted)] dark:hover:bg-[var(--pq-hover)]"
                >
                  {l('恢复默认', 'Reset to Default')}
                </button>
              ) : null}
            </div>
            <PathAuthorizationWarning
              status={authorizationStatus?.translatedPdfDir}
              error={authorizationError?.field === 'translatedPdfDir' ? authorizationError.message : undefined}
              disabled={libraryLoading}
              l={l}
              onSelect={() => void selectDirectoryAndRefresh(onSelectTranslatedPdfStorageDir, 'translatedPdfDir')}
            />
          </SettingsField>

          <SettingsField
            label={l('OpenAlex 元数据源', 'OpenAlex metadata source')}
            description={l(
              '导入和批量解析会优先查询 OpenAlex，再使用 Crossref 兜底。API Key 可选；mailto 有助于进入 OpenAlex polite pool。',
              'Import and batch parsing query OpenAlex first, with Crossref fallback. API key is optional; mailto helps OpenAlex place requests in the polite pool.',
            )}
          >
            <ToggleRow
              title={l('启用 OpenAlex', 'Enable OpenAlex')}
              description={l(
                '关闭后将跳过 OpenAlex，只使用其他可用的元数据来源。',
                'When disabled, PaperQuay skips OpenAlex and uses other available metadata sources.',
              )}
              checked={activeLibrarySettings.openAlexEnabled}
              onChange={(checked) => updateLibrarySetting('openAlexEnabled', checked)}
            />
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
                  {l('OpenAlex API Key（可选）', 'OpenAlex API Key (optional)')}
                </div>
                <SettingsInput
                  value={activeLibrarySettings.openAlexApiKey}
                  onChange={(event) => updateLibrarySetting('openAlexApiKey', event.target.value)}
                  type="password"
                  placeholder={l('Premium key，可留空', 'Premium key, can be empty')}
                />
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
                  {l('OpenAlex mailto（推荐）', 'OpenAlex mailto (recommended)')}
                </div>
                <SettingsInput
                  value={activeLibrarySettings.openAlexMailto}
                  onChange={(event) => updateLibrarySetting('openAlexMailto', event.target.value)}
                  placeholder="name@example.com"
                />
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('导入文件处理', 'Import file handling')}
            description={l(
              '复制最安全；移动会整理原文件；保留原路径适合只建立索引。Zotero 导入通常建议使用复制。',
              'Copy is safest. Move organizes original files. Keep path indexes files without copying. Copy is usually best for Zotero imports.',
            )}
          >
            <SettingsSelect
              value={activeLibrarySettings.importMode}
              onChange={(event) =>
                updateLibrarySetting('importMode', event.target.value as LibraryImportMode)
              }
            >
              <option value="copy">{l('复制到文献库文件夹', 'Copy into library folder')}</option>
              <option value="move">{l('移动到文献库文件夹', 'Move into library folder')}</option>
              <option value="keep">{l('保留原路径', 'Keep original path')}</option>
            </SettingsSelect>
            <SettingsInput
              value={activeLibrarySettings.fileNamingRule}
              onChange={(event) => updateLibrarySetting('fileNamingRule', event.target.value)}
              placeholder="{author}_{year}_{title}"
              className="font-mono"
            />
          </SettingsField>

          <div className="grid gap-3 md:grid-cols-2">
            <ToggleRow
              title={l('自动重命名 PDF', 'Automatically rename PDFs')}
              description={l('导入时按命名规则生成更稳定的文件名。', 'Generate stable filenames during import.')}
              checked={activeLibrarySettings.autoRenameFiles}
              onChange={(checked) => updateLibrarySetting('autoRenameFiles', checked)}
            />
            <ToggleRow
              title={l('保留原始路径记录', 'Preserve original path')}
              description={l('复制后仍记录来源路径，便于追溯。', 'Keep the source path after copying for traceability.')}
              checked={activeLibrarySettings.preserveOriginalPath}
              onChange={(checked) => updateLibrarySetting('preserveOriginalPath', checked)}
            />
            <ToggleRow
              title={l('按分类创建文件夹', 'Create category folders')}
              description={l('导入时按目标分类组织子文件夹。', 'Organize imported files into category folders.')}
              checked={activeLibrarySettings.createCategoryFolders}
              onChange={(checked) => updateLibrarySetting('createCategoryFolders', checked)}
            />
            <ToggleRow
              title={l('监听文件夹', 'Folder watch')}
              description={l('监听新 PDF 并送入导入队列。', 'Watch for new PDFs and send them to the import queue.')}
              checked={activeLibrarySettings.folderWatchEnabled}
              onChange={(checked) => updateLibrarySetting('folderWatchEnabled', checked)}
            />
          </div>

          <div>
            <SettingsField
              label={l('Zotero 本地数据目录', 'Zotero Local Data Directory')}
              description={l(
                '用于读取 Zotero 附件与分类树，目录中应包含 zotero.sqlite。',
                'Used to read Zotero attachments and collection trees. The directory should contain zotero.sqlite.',
              )}
            >
              <SettingsInput
                value={zoteroLocalDataDir}
                onChange={(event) => onZoteroLocalDataDirChange(event.target.value)}
                placeholder={l(
                  '例如 C:\\Users\\Lenovo\\Zotero',
                  'Example: C:\\Users\\Lenovo\\Zotero',
                )}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onDetectLocalZotero}
                  disabled={libraryLoading}
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
                >
                  {l('自动查找', 'Auto Detect')}
                </button>
                <button
                  type="button"
                  onClick={onSelectLocalZoteroDir}
                  disabled={libraryLoading}
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
                >
                  {l('选择目录', 'Select Directory')}
                </button>
                <button
                  type="button"
                  onClick={onReloadLocalZotero}
                  disabled={libraryLoading}
                  className="pq-button-primary px-3 py-2 text-sm"
                >
                  {l('重新读取', 'Reload')}
                </button>
                <button
                  type="button"
                  onClick={onImportLocalZotero}
                  disabled={libraryLoading}
                  className="rounded-xl bg-[var(--pq-accent-button-bg)] px-3 py-2 text-sm font-medium text-[var(--pq-accent-button-text)] transition hover:bg-[var(--pq-accent-button-bg-hover)] disabled:opacity-60"
                >
                  {l('读取并导入本地文库', 'Read and Import to Library')}
                </button>
              </div>
            </SettingsField>
          </div>

          <ToggleRow
            title={l('文库显示阅读热力', 'Show Reading Heat in Library')}
            description={l(
              '在“我的文库”条目右侧显示 PDF 阅读停留分布。',
              'Show PDF reading-time distribution on the right side of library rows.',
            )}
            checked={settings.showLibraryReadingHeatmap}
            onChange={(checked) => onSettingChange('showLibraryReadingHeatmap', checked)}
          />

          <SettingsField
            label={l('Zotero Web 回退', 'Zotero Web Fallback')}
            description={l(
              '当本地 PDF 缺失时，通过 Zotero Web API 回退获取附件。',
              'When the local PDF is missing, fetch the attachment through the Zotero Web API fallback.',
            )}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">API Key</div>
                <SettingsInput
                  value={zoteroApiKey}
                  onChange={(event) => onZoteroApiKeyChange(event.target.value)}
                  type="password"
                  placeholder={l(
                    '仅在本地 PDF 缺失时填写 API Key',
                    'Only required when the local PDF is missing.',
                  )}
                />
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">User ID</div>
                <SettingsInput
                  value={zoteroUserId}
                  onChange={(event) => onZoteroUserIdChange(event.target.value)}
                  placeholder={l(
                    '可留空，首次回退时自动获取',
                    'Optional. Auto-detected on first fallback.',
                  )}
                />
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('远程 PDF 下载目录', 'Remote PDF Download Directory')}
            description={l(
              '当通过 Zotero Web 获取 PDF 时，保存到此目录。',
              'When downloading PDFs through Zotero Web, save them to this directory.',
            )}
          >
            <SettingsInput
              value={settings.remotePdfDownloadDir}
              onChange={(event) => onSettingChange('remotePdfDownloadDir', event.target.value)}
              placeholder={l(
                '选择本地目录保存下载的 PDF',
                'Choose a local directory for downloaded PDFs',
              )}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={onSelectRemotePdfDownloadDir}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                <FolderOpen className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {l('选择目录', 'Select Directory')}
              </button>
              <button
                type="button"
                onClick={() => onSettingChange('remotePdfDownloadDir', '')}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                {l('清空路径', 'Clear Path')}
              </button>
            </div>
          </SettingsField>
        </>
      ) : null}

      {activeSection === 'reading' ? (
        <>
          <ToggleRow
            title={l('自动加载同名 JSON', 'Auto Load Sibling JSON')}
            description={l(
              '打开 PDF 时，自动尝试加载同目录下对应的 content_list_v2.json。',
              'When opening a PDF, automatically try to load the matching content_list_v2.json from the same directory.',
            )}
            checked={settings.autoLoadSiblingJson}
            onChange={(checked) => onSettingChange('autoLoadSiblingJson', checked)}
          />
          <ToggleRow
            title={l('平滑滚动联动', 'Smooth Linked Scrolling')}
            description={l(
              '在 PDF 与结构块之间联动时，使用更平滑的滚动定位。',
              'Use smoother scrolling when navigating between the PDF and structured blocks.',
            )}
            checked={settings.smoothScroll}
            onChange={(checked) => onSettingChange('smoothScroll', checked)}
          />
          <ToggleRow
            title={l('统计 PDF 阅读热力', 'Track PDF Reading Heat')}
            description={l(
              '记录 PDF 不同位置的停留时长，用于阅读热力进度和文库阅读概览。',
              'Record time spent at different PDF positions for the reading heat progress and library overview.',
            )}
            checked={settings.enablePdfReadingHeatmap}
            onChange={(checked) => onSettingChange('enablePdfReadingHeatmap', checked)}
          />
          <ToggleRow
            title={l('紧凑阅读模式', 'Compact Reading Mode')}
            description={l(
              '压缩结构块列表的间距，适合长文快速通读。',
              'Reduce block spacing for faster reading in long documents.',
            )}
            checked={settings.compactReading}
            onChange={(checked) => onSettingChange('compactReading', checked)}
          />
          <SettingsField
            label={l('阅读正文字体', 'Reader Body Font')}
            description={l(
              '在结构化阅读视图中切换无衬线与学术衬线字体（公式与代码块保持独立字体）。',
              'Switch between sans-serif and academic serif typography in structured reading view (math and code keep their dedicated fonts).',
            )}
          >
            <SettingsSelect
              value={settings.readerFontFamily}
              onChange={(event) =>
                onSettingChange(
                  'readerFontFamily',
                  event.target.value as ReaderSettings['readerFontFamily'],
                )
              }
            >
              <option value="sans">{l('无衬线（默认）', 'Sans-serif (Default)')}</option>
              <option value="serif">{l('学术衬线（Source Serif / 宋体）', 'Academic Serif')}</option>
            </SettingsSelect>
          </SettingsField>
          <ToggleRow
            title={l('显示块元信息', 'Show Block Metadata')}
            description={l(
              '在结构块中显示页码、类型等辅助信息。',
              'Show page numbers, block types, and related metadata in the block view.',
            )}
            checked={settings.showBlockMeta}
            onChange={(checked) => onSettingChange('showBlockMeta', checked)}
          />
          <ToggleRow
            title={l('隐藏页眉页脚类块', 'Hide Page Decoration Blocks')}
            description={l(
              '在右侧结构块视图中隐藏 page_number、page_footer 等页面装饰内容。',
              'Hide page_header, page_footer, page_number, page_footnote, and similar decorative content from the block view.',
            )}
            checked={settings.hidePageDecorationsInBlockView}
            onChange={(checked) =>
              onSettingChange('hidePageDecorationsInBlockView', checked)
            }
          />
          <ToggleRow
            title={l('柔和页面阴影', 'Soft Page Shadow')}
            description={l(
              '为 PDF 页面添加更轻的阴影层次。',
              'Render PDF pages with a softer shadow treatment.',
            )}
            checked={settings.softPageShadow}
            onChange={(checked) => onSettingChange('softPageShadow', checked)}
          />
        </>
      ) : null}

      {activeSection === 'mineru' ? (
        <>
          <SettingsField
            label="MinerU API Token"
            description={
              <span>
                {l(
                  '配置后可将本地 PDF 发送给 MinerU 并生成结构化 JSON。支持同时录入多个 Key（每行一个或逗号分隔），解析时将自动轮换调度并在额度耗尽时故障切换。可前往 ',
                  'Configure this to send local PDFs to MinerU and generate structured JSON. Supports multiple keys (one per line or comma-separated) with round-robin rotation and automatic failover. Visit ',
                )}
                <button
                  type="button"
                  onClick={() => void openExternalUrl('https://mineru.net/')}
                  className="font-semibold text-[var(--pq-info)] underline decoration-[color-mix(in_srgb,var(--pq-info)_55%,transparent)] underline-offset-2 transition hover:text-[var(--pq-info)] "
                >
                  https://mineru.net/
                </button>
                {l(' 获取或管理免费 API Key。', ' to get or manage your free API key.')}
              </span>
            }
          >
            <div className="space-y-2">
              <div className="relative">
                <SettingsTextarea
                  rows={showMineruTokens ? Math.min(Math.max(mineruTokens.length + 1, 3), 8) : 3}
                  value={mineruApiToken}
                  onChange={(event) => onMineruApiTokenChange(event.target.value)}
                  style={!showMineruTokens ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined}
                  placeholder={l(
                    '输入 MinerU API Token（支持多个 Key，一行一个）\n例如：\nkey_01xxxxxxxx\nkey_02xxxxxxxx',
                    'Enter MinerU API Token (supports multiple keys, one per line)\nExample:\nkey_01xxxxxxxx\nkey_02xxxxxxxx',
                  )}
                  className="font-mono text-xs pr-10"
                />
                <button
                  type="button"
                  onClick={() => setShowMineruTokens((prev) => !prev)}
                  className="absolute right-2.5 top-2.5 rounded-lg p-1.5 text-[var(--pq-text-faint)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text-muted)] transition"
                  title={showMineruTokens ? l('隐藏 API Key', 'Hide API Keys') : l('显示 API Key', 'Show API Keys')}
                  aria-label={showMineruTokens ? l('隐藏 API Key', 'Hide API Keys') : l('显示 API Key', 'Show API Keys')}
                >
                  {showMineruTokens ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1.5">
                  <span
                    className={clsx(
                      'inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-medium',
                      mineruTokens.length > 0
                        ? 'bg-[var(--pq-success-bg)] text-[var(--pq-success)] '
                        : 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)] ',
                    )}
                  >
                    {mineruTokens.length > 0 ? (
                      <>
                        <span className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--pq-success)]" />
                        {l(
                          `已识别 ${mineruTokens.length} 个 Key（轮换使用）`,
                          `${mineruTokens.length} Key(s) active (Round-robin)`,
                        )}
                      </>
                    ) : (
                      <>
                        <span className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--pq-warning)]" />
                        {l('尚未配置 Key', 'No Keys Configured')}
                      </>
                    )}
                  </span>
                </div>
                {mineruTokens.length > 1 ? (
                  <span className="text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)] text-[11px]">
                    {l(
                      '解析时自动轮询分发，若单 Key 额度耗尽将自动尝试下一个',
                      'Round-robin distribution with automatic failover if quota exhausted',
                    )}
                  </span>
                ) : null}
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('MinerU API Base URL', 'MinerU API Base URL')}
            description={l(
              '留空时使用官方地址 https://mineru.net/api/v4；本地部署 MinerU 时填写兼容的 API 根地址。',
              'Leave empty to use the official https://mineru.net/api/v4 endpoint. For a local MinerU deployment, enter the compatible API root URL.',
            )}
          >
            <SettingsInput
              value={settings.mineruApiBaseUrl}
              onChange={(event) => onSettingChange('mineruApiBaseUrl', event.target.value)}
              placeholder="https://mineru.net/api/v4"
            />
          </SettingsField>

          <SettingsField
            label={l('MinerU 解析默认参数', 'MinerU Default Parse Parameters')}
            description={l(
              '作为全局默认解析配置；在单篇论文点击「重新识别…」时仍可针对本次任务临时覆盖。',
              'Global defaults for MinerU parsing; you can still override them per paper in the Re-parse dialog.',
            )}
          >
            <div className="grid gap-3 md:grid-cols-3">
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('解析模型', 'Model Version')}
                </span>
                <SettingsSelect
                  value={settings.mineruModelVersion}
                  onChange={(event) =>
                    onSettingChange(
                      'mineruModelVersion',
                      event.target.value as ReaderSettings['mineruModelVersion'],
                    )
                  }
                >
                  <option value="vlm">{l('VLM（推荐）', 'VLM (Recommended)')}</option>
                  <option value="pipeline">{l('Pipeline（传统流水线）', 'Pipeline')}</option>
                </SettingsSelect>
              </label>
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('识别语言', 'Language')}
                </span>
                <SettingsSelect
                  value={settings.mineruLanguage}
                  onChange={(event) => onSettingChange('mineruLanguage', event.target.value)}
                >
                  {mineruLanguageOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </SettingsSelect>
              </label>
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('OCR 策略', 'OCR Mode')}
                </span>
                <SettingsSelect
                  value={settings.mineruOcrMode}
                  onChange={(event) =>
                    onSettingChange(
                      'mineruOcrMode',
                      event.target.value as ReaderSettings['mineruOcrMode'],
                    )
                  }
                >
                  <option value="auto">{l('自动兜底（失败切 OCR）', 'Auto Fallback')}</option>
                  <option value="force">{l('强制 OCR（扫描件）', 'Force OCR (Scanned PDF)')}</option>
                </SettingsSelect>
              </label>
            </div>
          </SettingsField>

          <SettingsField
            label={l('MinerU 缓存目录', 'MinerU Cache Directory')}
            description={l(
              '用于保存 content_list_v2.json、middle.json、full.md 与 manifest 等解析产物。',
              'Stores content_list_v2.json, middle.json, full.md, manifest, and related parse outputs.',
            )}
          >
            <SettingsInput
              value={settings.mineruCacheDir}
              onChange={(event) => onSettingChange('mineruCacheDir', event.target.value)}
              placeholder={l(
                '选择一个本地目录保存 MinerU 结果',
                'Choose a local directory to store MinerU outputs',
              )}
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => void selectDirectoryAndRefresh(onSelectMineruCacheDir, 'mineruCacheDir')}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                <FolderOpen className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {l('选择目录', 'Select Directory')}
              </button>
              <button
                type="button"
                onClick={() => onSettingChange('mineruCacheDir', '')}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
              >
                {l('清空路径', 'Clear Path')}
              </button>
              {onRepairMineruCacheImages ? (
                <button
                  type="button"
                  onClick={() => void onRepairMineruCacheImages()}
                  title={l(
                    '扫描全部缓存，把指向不存在文件的图片引用重新指向实际的 part_N_ 文件。幂等，可随时重复执行。',
                    'Scan every cache and repoint image references that point at missing files to the actual part_N_ files. Idempotent and safe to re-run.',
                  )}
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
                >
                  <Wrench className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                  {l('修复图片引用', 'Repair Image References')}
                </button>
              ) : null}
            </div>
            <PathAuthorizationWarning
              status={authorizationStatus?.mineruCacheDir}
              error={authorizationError?.field === 'mineruCacheDir' ? authorizationError.message : undefined}
              l={l}
              onSelect={() => void selectDirectoryAndRefresh(onSelectMineruCacheDir, 'mineruCacheDir')}
            />
          </SettingsField>

          <SettingsField
            label={l('MinerU 自动解析与批量任务', 'MinerU Automation and Batch Jobs')}
            description={l(
              '控制 MinerU 自动解析、批量解析和并发数。',
              'Control MinerU auto parsing, batch parsing, and concurrency.',
            )}
          >
            <div className="space-y-3">
              <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_140px]">
                <div className="rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-3">
                  <div className="text-sm font-medium text-[var(--pq-text)]">
                    {l('MinerU 批处理并发数', 'MinerU Batch Concurrency')}
                  </div>
                  <div className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">
                    {l(
                      '控制批量 MinerU 解析的并发度，数值过高可能导致限流或性能波动。',
                      'Controls batch MinerU parse concurrency. Values that are too high may cause rate limits or unstable performance.',
                    )}
                  </div>
                </div>
                <SettingsInput
                  type="number"
                  min={1}
                  max={8}
                  step={1}
                  value={String(settings.libraryBatchConcurrency)}
                  onChange={(event) =>
                    onSettingChange(
                      'libraryBatchConcurrency',
                      clampBatchConcurrency(Number(event.target.value)),
                    )
                  }
                />
              </div>
              <ToggleRow
                title={l('自动执行 MinerU 解析', 'Auto Run MinerU Parse')}
                description={l(
                  '检测到可处理 PDF 时自动触发 MinerU 解析。',
                  'Automatically trigger MinerU parsing when a processable PDF is detected.',
                )}
                checked={settings.autoMineruParse}
                onChange={(checked) => onSettingChange('autoMineruParse', checked)}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onBatchMineruParse}
                  disabled={batchMineruRunning}
                  className="pq-button-primary px-4 py-2 text-sm"
                >
                  {batchMineruRunning
                    ? l('处理中...', 'Processing...')
                    : l('启动 MinerU 批量解析', 'Start MinerU Batch Parse')}
                </button>
                {batchMineruRunning ? (
                  <button
                    type="button"
                    onClick={onToggleBatchMineruPause}
                    className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
                  >
                    {batchMineruPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                  </button>
                ) : null}
                {batchMineruRunning ? (
                  <button
                    type="button"
                    onClick={onCancelBatchMineru}
                    className="rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-4 py-2 text-sm text-[var(--pq-danger)] transition hover:bg-[var(--pq-error-bg)]"
                  >
                    {l('取消', 'Cancel')}
                  </button>
                ) : null}
              </div>
              <BatchProgressCard
                title={l('MinerU 批量解析进度', 'MinerU Batch Progress')}
                progress={batchMineruProgress}
                tone="indigo"
              />
            </div>
          </SettingsField>
        </>
      ) : null}

      <ReaderPreferencesModelsSection
        active={activeSection === 'models'}
        l={l}
        uiLanguage={settings.uiLanguage}
        settings={settings}
        qaModelPresets={qaModelPresets}
        onSettingChange={onSettingChange}
        onListLlmModels={onListLlmModels}
        onTestLlmConnection={onTestLlmConnection}
        onQaModelPresetAdd={onQaModelPresetAdd}
        onQaModelPresetRemove={onQaModelPresetRemove}
        onQaModelPresetChange={onQaModelPresetChange}
      />

      <BackupTransferSection
        active={activeSection === 'backup'}
        l={l}
      />

      <McpSettingsSection
        active={activeSection === 'mcp'}
        l={l}
      />

      <UpdateSettingsSection
        active={activeSection === 'updates'}
        l={l}
      />

      {activeSection === 'models' ? (
        <SettingsField
          label={l('本地 RAG Embedding 配置', 'Local RAG Embedding Configuration')}
          description={l(
            '本地 RAG 会只读取这里的 Base URL、API Key 和 Model，不再复用 AI 模型预设。',
            'Local RAG reads only the Base URL, API key, and model configured here instead of the shared AI model presets.',
          )}
        >
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-2 md:col-span-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                {l('Base URL', 'Base URL')}
              </div>
              <SettingsInput
                value={settings.embeddingBaseUrl}
                onChange={(event) => onSettingChange('embeddingBaseUrl', event.target.value)}
                placeholder="https://api.openai.com"
              />
            </div>
            <div className="space-y-2 md:col-span-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">API Key</div>
              <SettingsInput
                value={embeddingApiKey}
                onChange={(event) => onEmbeddingApiKeyChange(event.target.value)}
                type="password"
                placeholder={l(
                  '输入 embedding 服务对应的 API Key',
                  'Enter the API key for the embedding service',
                )}
              />
            </div>
            <div className="space-y-2 md:col-span-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                {l('Model', 'Model')}
              </div>
              <SettingsInput
                value={settings.embeddingModel}
                onChange={(event) => onSettingChange('embeddingModel', event.target.value)}
                placeholder="text-embedding-3-small / Qwen/Qwen3-Embedding-8B"
              />
            </div>
            <div className="space-y-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                {l('Dimensions', 'Dimensions')}
              </div>
              <SettingsInput
                type="number"
                min={0}
                max={4096}
                value={settings.embeddingDimensions ?? ''}
                onChange={(event) =>
                  onSettingChange(
                    'embeddingDimensions',
                    event.target.value.trim()
                      ? Math.max(1, Math.min(4096, Number(event.target.value) || 0))
                      : null,
                  )
                }
                placeholder={l('留空表示使用服务默认维度', 'Leave empty to use the provider default')}
              />
              <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {l(
                  '只有服务支持 `dimensions` 参数时才会生效；修改后会使用新的索引键。',
                  'Only used when the provider supports the `dimensions` field. Changes produce a new index key.',
                )}
              </div>
            </div>
            <div className="space-y-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                {l('请求超时（秒）', 'Request Timeout (s)')}
              </div>
              <SettingsInput
                type="number"
                min={10}
                max={600}
                value={String(settings.embeddingRequestTimeoutSeconds)}
                onChange={(event) =>
                  onSettingChange(
                    'embeddingRequestTimeoutSeconds',
                    Math.max(10, Math.min(600, Number(event.target.value) || 180)),
                  )
                }
              />
            </div>
            <div className="space-y-2">
              <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                {l('索引批大小', 'Index Batch Size')}
              </div>
              <SettingsInput
                type="number"
                min={1}
                max={128}
                value={String(settings.embeddingBatchSize)}
                onChange={(event) =>
                  onSettingChange(
                    'embeddingBatchSize',
                    Math.max(1, Math.min(128, Number(event.target.value) || 24)),
                  )
                }
              />
              <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {l(
                  '控制索引阶段每批送去 embedding 接口的 chunk 数。数值越大通常越快，但更容易触发限流或超时。',
                  'Controls how many chunks are sent to the embedding API per indexing batch. Larger values are usually faster but more likely to hit rate limits or timeouts.',
                )}
              </div>
            </div>
          </div>

          <div className="rounded-2xl border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-info)]">
            {l(
              '建议填写专门的 embeddings 模型，而不是普通 chat 模型。Base URL 可填写服务根地址、`/v1`，或完整 `.../v1/embeddings`；软件会自动规范化后交给后端执行。这里的维度、超时和索引批大小也会真实影响本地 RAG 的 embedding 请求与索引行为。',
              'Use a dedicated embeddings model instead of a regular chat model. The Base URL can be the provider root, `/v1`, or the full `.../v1/embeddings` endpoint; the app normalizes it before sending requests from the backend. The dimensions, timeout, and index batch size configured here also affect local RAG embedding requests and indexing behavior.',
            )}
          </div>

          {!settings.embeddingBaseUrl.trim() ||
          !settings.embeddingModel.trim() ||
          !embeddingApiKey.trim() ? (
            <div className="rounded-2xl border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]">
              {l(
                'Base URL、API Key 和 Model 需要同时填写，本地 RAG 才能建立或查询向量索引。',
                'Fill in the Base URL, API key, and model before local RAG can build or query the vector index.',
              )}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => void handleTestEmbeddingConnection()}
              disabled={!embeddingConfigured || embeddingTestState.status === 'testing'}
              className="pq-button inline-flex items-center gap-2 px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
            >
              {embeddingTestState.status === 'testing' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
              ) : null}
              {l('测试 Embedding 连接', 'Test Embedding Connection')}
            </button>
            {embeddingTestState.message ? (
              <div
                className={clsx(
                  'min-w-0 flex-1 rounded-2xl border px-3 py-2 text-xs leading-5',
                  embeddingTestState.status === 'ok'
                    ? 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                    : embeddingTestState.status === 'fail'
                      ? 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]'
                      : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]',
                )}
              >
                {embeddingTestState.message}
              </div>
            ) : null}
          </div>
        </SettingsField>
      ) : null}

      {activeSection === 'translation' ? (
        <>
          <SettingsField
            label={l('翻译体验', 'Translation Experience')}
            description={l(
              '配置语言方向、自动划词翻译和文档级翻译操作。',
              'Configure language direction, auto selection translation, and document-level translation actions.',
            )}
          >
            <div className="grid gap-3 md:grid-cols-2">
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('源语言', 'Source Language')}
                </div>
                <SettingsSelect
                  value={settings.translationSourceLanguage}
                  onChange={(event) =>
                    onSettingChange('translationSourceLanguage', event.target.value)
                  }
                >
                  {languageOptions.map((language) => (
                    <option key={language.value} value={language.value}>
                      {language.label}
                    </option>
                  ))}
                </SettingsSelect>
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('目标语言', 'Target Language')}
                </div>
                <SettingsSelect
                  value={settings.translationTargetLanguage}
                  onChange={(event) =>
                    onSettingChange('translationTargetLanguage', event.target.value)
                  }
                >
                  {languageOptions
                    .filter((language) => language.value !== 'auto')
                    .map((language) => (
                      <option key={language.value} value={language.value}>
                        {language.label}
                      </option>
                    ))}
                </SettingsSelect>
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
              {l(
                '整篇翻译会按结构块分批调用模型，并将结果缓存到当前文档会话中。',
                'Full-document translation is executed in batches by structured blocks and cached in the current document session.',
              )}
            </div>

            <ToggleRow
              title={l('启用划词翻译浮层', 'Enable Selection Translation Popover')}
              description={l(
                '在 PDF 或结构化正文中选中文本后，显示划词翻译浮层和相关操作。',
                'Show the selection translation popover and related actions after selecting text in the PDF or structured text.',
              )}
              checked={settings.enableSelectionTranslation}
              onChange={(checked) => onSettingChange('enableSelectionTranslation', checked)}
            />

            <ToggleRow
              title={l('点击 PDF 段落显示译文', 'Show Translation When Clicking PDF Paragraphs')}
              description={l(
                '在 PDF 阅读模式点击 MinerU 解析出的段落时，弹出该段缓存译文或单段翻译入口。',
                'In PDF reading mode, show cached paragraph translation or a one-paragraph translation action when clicking MinerU parsed paragraphs.',
              )}
              checked={settings.enablePdfParagraphTranslationPopover}
              onChange={(checked) => onSettingChange('enablePdfParagraphTranslationPopover', checked)}
            />

            <ToggleRow
              title={l('自动翻译划词', 'Auto Translate Selection')}
              description={l(
                '划词翻译浮层开启时，选中文本后自动请求翻译，无需手动点击翻译按钮。',
                'When the selection translation popover is enabled, automatically translate selected text without requiring a manual click.',
              )}
              checked={settings.autoTranslateSelection}
              onChange={(checked) => onSettingChange('autoTranslateSelection', checked)}
            />

            <ToggleRow
              title={l('划词翻译后高亮原文', 'Highlight Source After Selection Translation')}
              description={l(
                '划词翻译完成后，在 PDF 或结构化正文中临时高亮刚刚翻译的原文位置。',
                'After selected-text translation completes, temporarily highlight the translated source text in the PDF or structured document.',
              )}
              checked={settings.highlightSelectionTranslation}
              onChange={(checked) => onSettingChange('highlightSelectionTranslation', checked)}
            />

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => (translating ? onCancelTranslate?.() : onTranslate?.())}
                disabled={translating ? !canCancelTranslate : !canTriggerTranslate}
                className={clsx(
                  'rounded-xl px-4 py-2 text-sm font-medium transition disabled:opacity-60',
                  translating
                    ? 'bg-[var(--pq-danger-button-bg)] text-[var(--pq-danger-button-text)] hover:bg-[var(--pq-danger-button-bg-hover)]'
                    : 'bg-[var(--pq-accent-button-bg)] text-[var(--pq-accent-button-text)] hover:bg-[var(--pq-accent-button-bg-hover)]',
                )}
              >
                <Languages className="mr-2 inline h-4 w-4" strokeWidth={1.8} />
                {translating
                  ? l('取消翻译', 'Cancel Translation')
                  : l('开始整篇翻译', 'Translate Document')}
              </button>
              <button
                type="button"
                onClick={() => onClearTranslations?.()}
                disabled={!canClearTranslations}
                className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
              >
                {l('清空翻译缓存', 'Clear Translation Cache')}
              </button>
            </div>
          </SettingsField>

          <SettingsField
            label={l('翻译吞吐配置', 'Translation Throughput')}
            description={l(
              '控制整篇翻译时每批块数与并发数。',
              'Control batch size and concurrency for full-document translation.',
            )}
          >
            <div className="grid gap-3 md:grid-cols-3">
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('每批块数', 'Blocks Per Batch')}
                </div>
                <SettingsInput
                  type="number"
                  min={1}
                  max={50}
                  value={String(settings.translationBatchSize)}
                  onChange={(event) =>
                    onSettingChange(
                      'translationBatchSize',
                      Math.max(1, Math.min(50, Number(event.target.value) || 1)),
                    )
                  }
                />
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('并发数', 'Concurrency')}
                </div>
                <SettingsInput
                  type="number"
                  min={1}
                  max={8}
                  value={String(settings.translationConcurrency)}
                  onChange={(event) =>
                    onSettingChange(
                      'translationConcurrency',
                      Math.max(1, Math.min(8, Number(event.target.value) || 1)),
                    )
                  }
                />
              </div>
              <div className="space-y-2">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('每分钟请求数', 'Requests Per Minute')}
                </div>
                <SettingsInput
                  type="number"
                  min={0}
                  max={600}
                  value={String(settings.translationRequestsPerMinute)}
                  onChange={(event) =>
                    onSettingChange(
                      'translationRequestsPerMinute',
                      Math.max(0, Math.min(600, Number(event.target.value) || 0)),
                    )
                  }
                />
                <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                  {l('填 0 表示不限制，由软件直接发送请求。', 'Use 0 for unlimited requests.')}
                </div>
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('翻译术语表与领域风格规则', 'Translation Glossary & Domain Style Rules')}
            description={l(
              '在核心学术翻译规范之后追加术语映射与风格偏好（单段、整篇批量与标题翻译统一生效）。',
              'Appended after core academic translation rules for single-segment, batch, and title translation.',
            )}
          >
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('术语表（每行一条：原词 => 译词）', 'Terminology Glossary (one per line: Source => Target)')}
                </div>
                <SettingsTextarea
                  rows={4}
                  value={settings.translationGlossary}
                  onChange={(event) => onSettingChange('translationGlossary', event.target.value)}
                  placeholder={l(
                    '例如：\nTransformer => Transformer\nAttention => 注意力机制\nAblation study => 消融实验',
                    'e.g.\nTransformer => Transformer\nAttention => 注意力机制\nAblation study => 消融实验',
                  )}
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('领域风格规则', 'Domain Style Rules')}
                </div>
                <SettingsTextarea
                  rows={3}
                  value={settings.translationStyleRules}
                  onChange={(event) => onSettingChange('translationStyleRules', event.target.value)}
                  placeholder={l(
                    '例如：流体力学与声学领域偏好；首次出现英文缩写保留括号原词；句式简明克制。',
                    'e.g. Prefer formal aeroacoustics terminology; keep English acronyms in parentheses on first mention.',
                  )}
                />
              </div>
            </div>
          </SettingsField>
        </>
      ) : null}

      {activeSection === 'summaryQa' ? (
        <>
          <SettingsField
            label={l('概览输入来源', 'Overview Input Source')}
            description={l(
              '决定概览生成优先读取 PDF 文本还是 MinerU Markdown。',
              'Decide whether overview generation should prefer PDF text or MinerU Markdown.',
            )}
          >
            <div className="rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3">
              <div className="text-xs font-medium uppercase tracking-[0.14em] text-[var(--pq-text-faint)]">
                {l('当前概览模型', 'Current Overview Preset')}
              </div>
              <div className="mt-2 text-sm font-medium text-[var(--pq-text)]">
                {activeSummaryPreset?.label || activeSummaryPreset?.model || l('未选择', 'Unselected')}
              </div>
              <div className="mt-1 truncate text-xs text-[var(--pq-text-muted)]">
                {activeSummaryPreset?.baseUrl || l('未配置 Base URL', 'Base URL not configured')}
              </div>
            </div>

            <div>
              <div className="mb-2 text-xs font-medium text-[var(--pq-text-muted)]">
                {l('概览输入模式', 'Overview Source Mode')}
              </div>
              <div className="grid gap-2">
                {summarySourceOptions.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => onSettingChange('summarySourceMode', option.value)}
                    className={
                      settings.summarySourceMode === option.value
                        ? 'rounded-2xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 text-left transition'
                        : 'rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-3 text-left transition hover:bg-[var(--pq-surface-3)]'
                    }
                  >
                    <div className="text-sm font-medium text-[var(--pq-text)]">{option.label}</div>
                    <div className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">{option.description}</div>
                  </button>
                ))}
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('概览输出语言', 'Overview Output Language')}
            description={l(
              '控制 AI 概览的生成语言；切换后会使用新的缓存 key，不会混用旧语言结果。',
              'Choose the language used for AI overviews. Changing it uses a separate cache key.',
            )}
          >
            <div className="grid gap-3">
              <SettingsSelect
                value={
                  summaryLanguageOptions.some(
                    (option) => option.value === settings.summaryOutputLanguage,
                  )
                    ? settings.summaryOutputLanguage
                    : 'custom'
                }
                onChange={(event) => {
                  if (event.target.value === 'custom') {
                    return;
                  }

                  onSettingChange('summaryOutputLanguage', event.target.value);
                }}
              >
                {summaryLanguageOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
                <option value="custom">{l('自定义语言', 'Custom Language')}</option>
              </SettingsSelect>

              <SettingsInput
                value={
                  settings.summaryOutputLanguage === 'follow-ui'
                    ? ''
                    : settings.summaryOutputLanguage
                }
                placeholder={l(
                  `例如：Chinese / English / Japanese；留空则${resolvedSummaryLanguage}`,
                  `e.g. Chinese / English / Japanese; leave empty for ${resolvedSummaryLanguage}`,
                )}
                onChange={(event) =>
                  onSettingChange(
                    'summaryOutputLanguage',
                    event.target.value.trimStart() || 'follow-ui',
                  )
                }
              />
              <div className="text-xs text-[var(--pq-text-muted)] dark:text-[var(--pq-text-muted)]">
                {l(
                  `当前实际输出语言：${resolvedSummaryLanguage}`,
                  `Effective output language: ${resolvedSummaryLanguage}`,
                )}
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('问答上下文来源', 'QA Context Source')}
            description={l(
              '控制问答时优先使用 MinerU Markdown 还是 PDF 文本。',
              'Choose whether QA should prefer MinerU Markdown or extracted PDF text.',
            )}
          >
            <div className="grid gap-2">
              {qaSourceOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => onSettingChange('qaSourceMode', option.value)}
                  className={
                    settings.qaSourceMode === option.value
                      ? 'rounded-2xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 text-left text-[var(--pq-accent)] transition'
                      : 'rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-3 text-left text-[var(--pq-text-muted)] transition hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-1)]'
                  }
                >
                  <div className="text-sm font-medium">{option.label}</div>
                  <div className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">{option.description}</div>
                </button>
              ))}
            </div>
          </SettingsField>

          <SettingsField
            label={l('本地 RAG 检索', 'Local RAG Retrieval')}
            description={l(
              '先检索相关片段，再回退到整篇上下文，可减少长文档问答失败和重复消耗。',
              'Retrieve relevant chunks first, then fall back to the original full-document context when needed.',
            )}
          >
            <div className="space-y-3">
              <ToggleRow
                title={l('启用本地 RAG', 'Enable Local RAG')}
                description={l(
                  '为当前文档建立或复用本地向量索引，并优先将命中的片段发送给问答模型。',
                  'Build or reuse a local vector index for the current document and prefer retrieved chunks for QA.',
                )}
                checked={settings.localRagEnabled}
                onChange={(checked) => onSettingChange('localRagEnabled', checked)}
              />
              <ToggleRow
                title={l('多轮追问自动改写检索词', 'Rewrite Follow-up Retrieval Queries')}
                description={l(
                  '默认开启。仅在多轮追问较短或含指代词时，结合最近 2 轮问答轻量改写检索词（4 秒超时自动回退原问句）。',
                  'Enabled by default. Rewrites short or coreferential follow-up questions using the last 2 turns before retrieval (4s timeout falls back silently).',
                )}
                checked={settings.qaQueryRewriteEnabled}
                onChange={(checked) => onSettingChange('qaQueryRewriteEnabled', checked)}
              />
              <div className="rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
                {l(
                  'Embedding 模型请在“AI 模型”分区配置；这里仅控制检索策略和 Top-K 检索块数。',
                  'Configure the embedding model in the AI Models section. This panel controls only retrieval strategy and Top-K retrieved blocks.',
                )}
              </div>
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2">
                  <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('检索来源模式', 'Retrieval Source Mode')}
                  </div>
                  <div className="grid gap-2">
                    {ragSourceOptions.map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        onClick={() => onSettingChange('ragSourceMode', option.value)}
                        className={
                          settings.ragSourceMode === option.value
                            ? 'rounded-2xl border border-[color-mix(in_srgb,var(--pq-accent)_28%,transparent)] bg-[var(--pq-accent-bg)] px-4 py-3 text-left text-[var(--pq-accent)] transition'
                            : 'rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-3 text-left text-[var(--pq-text-muted)] transition hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-surface-1)]'
                        }
                      >
                        <div className="text-sm font-medium">{option.label}</div>
                        <div className="mt-1 text-xs leading-5 text-[var(--pq-text-muted)]">{option.description}</div>
                      </button>
                    ))}
                  </div>
                </div>
                <div className="space-y-2">
                  <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('Top-K 检索块数', 'Top-K Retrieved Blocks')}
                  </div>
                  <SettingsInput
                    type="number"
                    min={1}
                    max={12}
                    value={String(settings.localRagTopK)}
                    onChange={(event) =>
                      onSettingChange(
                        'localRagTopK',
                        Math.max(1, Math.min(12, Number(event.target.value) || 1)),
                      )
                    }
                  />
                  <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                    {l(
                      '控制每次 RAG 选取几个最相近的上下文块。建议范围 4-8；值越大，发送给模型的内容越多，也更容易撑大上下文。',
                      'Controls how many closest context blocks RAG sends to the model. Recommended range: 4-8; higher values add more context and grow the prompt faster.',
                    )}
                  </div>
                </div>
              </div>
              {settings.localRagEnabled ? (
                <div className="space-y-2 rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                      {l('知识库索引管理', 'Knowledge Base Indexing')}
                    </div>
                    {ragIndexOverview ? (
                      <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                        {l(
                          `已索引 ${ragIndexOverview.ready} · 待更新 ${ragIndexOverview.stale} · 待索引 ${ragIndexOverview.pending + ragIndexOverview.unindexed} · 失败 ${ragIndexOverview.failed} · 已排除 ${ragIndexOverview.excluded}`,
                          `Indexed ${ragIndexOverview.ready} · Update pending ${ragIndexOverview.stale} · Pending ${ragIndexOverview.pending + ragIndexOverview.unindexed} · Failed ${ragIndexOverview.failed} · Excluded ${ragIndexOverview.excluded}`,
                        )}
                      </div>
                    ) : null}
                  </div>
                  <ToggleRow
                    title={l('MinerU 解析后自动建立索引', 'Index after MinerU parsing')}
                    description={l(
                      '解析完成后在后台把该文献纳入本地知识库；不会在启动时扫描全库。',
                      'Add the paper to the local knowledge base after parsing. Startup does not scan the whole library.',
                    )}
                    checked={settings.ragAutoIndexAfterParse}
                    onChange={(checked) => onSettingChange('ragAutoIndexAfterParse', checked)}
                  />
                  <ToggleRow
                    title={l('失败索引自动重试', 'Retry failed indexes automatically')}
                    description={l(
                      '默认关闭。开启后只在冷却结束、且不是认证/余额错误时重试；可能产生 Embedding 费用。',
                      'Off by default. Retries only after cooldown and never after auth/billing errors; embedding calls may cost money.',
                    )}
                    checked={settings.ragAutoRetryFailed}
                    onChange={(checked) => onSettingChange('ragAutoRetryFailed', checked)}
                  />
                  {settings.ragAutoRetryFailed ? (
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="text-xs font-medium text-[var(--pq-text-muted)]">
                        {l('最多重试次数', 'Max attempts')}
                        <select
                          className="pq-input mt-1 h-9 w-full px-2 text-sm"
                          value={String(settings.ragAutoRetryMaxAttempts)}
                          onChange={(event) => onSettingChange('ragAutoRetryMaxAttempts', Number(event.target.value))}
                        >
                          {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}</option>)}
                        </select>
                      </label>
                      <label className="text-xs font-medium text-[var(--pq-text-muted)]">
                        {l('重试间隔', 'Retry interval')}
                        <select
                          className="pq-input mt-1 h-9 w-full px-2 text-sm"
                          value={String(settings.ragAutoRetryIntervalMinutes)}
                          onChange={(event) => onSettingChange('ragAutoRetryIntervalMinutes', Number(event.target.value))}
                        >
                          {[5, 15, 30, 60, 120, 240].map((value) => (
                            <option key={value} value={value}>{l(`${value} 分钟`, `${value} min`)}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => onBatchRagIndex?.({ mode: 'missing' })}
                      disabled={!ragIndexAvailable || ragIndexRunning}
                      className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
                    >
                      {ragIndexRunning
                        ? l('索引中...', 'Indexing...')
                        : l('为未建立索引的文献建索引', 'Index Papers Without an Index')}
                    </button>
                    {ragIndexOverview && ragIndexOverview.stale > 0 && !ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={() => onBatchRagIndex?.({ mode: 'stale' })}
                        disabled={!ragIndexAvailable}
                        className="rounded-xl border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-4 py-2 text-sm text-[var(--pq-warning)] transition hover:bg-[var(--pq-warning-bg)] disabled:opacity-60"
                      >
                        {l('更新过期索引', 'Update Outdated Indexes')}
                      </button>
                    ) : null}
                    {ragIndexOverview && ragIndexOverview.failed > 0 && !ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={() => onBatchRagIndex?.({ mode: 'failed' })}
                        disabled={!ragIndexAvailable}
                        className="rounded-xl border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-4 py-2 text-sm text-[var(--pq-warning)] transition hover:bg-[var(--pq-warning-bg)] disabled:opacity-60"
                      >
                        {l('仅重建失败索引', 'Retry Failed Indexes')}
                      </button>
                    ) : null}
                    {ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={onToggleRagIndexPause}
                        className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
                      >
                        {ragIndexPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                      </button>
                    ) : null}
                    {ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={onCancelRagIndex}
                        className="rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-4 py-2 text-sm text-[var(--pq-danger)] transition hover:bg-[var(--pq-error-bg)]"
                      >
                        {l('取消', 'Cancel')}
                      </button>
                    ) : null}
                  </div>
                  {ragStorageStats ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border)] pt-2">
                      <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
                        {l(
                          `索引库 ${formatFileSize(ragStorageStats.fileBytes)} · 可回收 ${formatFileSize(ragStorageStats.reclaimableBytes)}`,
                          `Index database ${formatFileSize(ragStorageStats.fileBytes)} · Reclaimable ${formatFileSize(ragStorageStats.reclaimableBytes)}`,
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={onCompactRagStorage}
                        disabled={!onCompactRagStorage || ragIndexRunning || ragCompacting}
                        className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
                      >
                        {ragCompacting
                          ? l('整理中...', 'Compacting...')
                          : l('整理索引存储', 'Compact Index Storage')}
                      </button>
                    </div>
                  ) : null}
                  {ragIndexProgress ? (
                    <BatchProgressCard
                      title={l('RAG 索引进度', 'RAG Indexing Progress')}
                      progress={ragIndexProgress}
                      tone="indigo"
                    />
                  ) : null}
                </div>
              ) : null}
            </div>
          </SettingsField>

          <SettingsField
            label={l('批量概览生成', 'Batch Overview Generation')}
            description={l(
              '为文库中已解析的论文批量生成概览。',
              'Generate overviews in batch for parsed papers in the library.',
            )}
          >
            <div className="space-y-3">
              <ToggleRow
                title={l('自动生成概览', 'Auto Generate Overview')}
                description={l(
                  '检测到结构化内容后自动生成概览预览。',
                  'Automatically generate an overview preview once structured content is available.',
                )}
                checked={settings.autoGenerateSummary}
                onChange={(checked) => onSettingChange('autoGenerateSummary', checked)}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onBatchGenerateSummaries}
                  disabled={batchSummaryRunning}
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)] disabled:opacity-60"
                >
                  {batchSummaryRunning
                    ? l('处理中...', 'Processing...')
                    : l('全部生成概览', 'Generate All Overviews')}
                </button>
                {batchSummaryRunning ? (
                  <button
                    type="button"
                    onClick={onToggleBatchSummaryPause}
                    className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-4 py-2 text-sm text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-2)]"
                  >
                    {batchSummaryPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                  </button>
                ) : null}
                {batchSummaryRunning ? (
                  <button
                    type="button"
                    onClick={onCancelBatchSummary}
                    className="rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-4 py-2 text-sm text-[var(--pq-danger)] transition hover:bg-[var(--pq-error-bg)]"
                  >
                    {l('取消', 'Cancel')}
                  </button>
                ) : null}
              </div>
              <BatchProgressCard
                title={l('批量概览生成进度', 'Batch Overview Progress')}
                progress={batchSummaryProgress}
                tone="emerald"
              />
            </div>
          </SettingsField>

          <SettingsField
            label={l('Prompt 补充指令与笔记提炼语言', 'Prompt Additional Instructions & Note Distill Language')}
            description={l(
              '补充指令追加在受保护的核心科研证据与输出契约之后，不会破坏引用标记或 JSON 结构。',
              'Additional instructions are appended after the protected evidence and formatting contract without breaking citations or JSON schemas.',
            )}
          >
            <div className="space-y-3">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('问答（QA）补充指令', 'QA Additional Instructions')}
                </div>
                <SettingsTextarea
                  rows={3}
                  value={settings.qaAdditionalInstructions}
                  onChange={(event) => onSettingChange('qaAdditionalInstructions', event.target.value)}
                  placeholder={l(
                    '例如：优先用要点和表格对比核心数值；涉及实验结论时同时注明数据集与指标口径。',
                    'e.g. Prefer concise bullets and tables for numeric comparisons; state dataset and metric definitions.',
                  )}
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('论文概览（Overview）补充指令', 'Overview Additional Instructions')}
                </div>
                <SettingsTextarea
                  rows={3}
                  value={settings.summaryAdditionalInstructions}
                  onChange={(event) => onSettingChange('summaryAdditionalInstructions', event.target.value)}
                  placeholder={l(
                    '例如：重点关注控制方程、数值求解方案与计算耗时对比。',
                    'e.g. Highlight governing equations, numerical solvers, and runtime comparisons.',
                  )}
                />
              </div>
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('AI 提炼摘录卡输出语言', 'Note Distillation Output Language')}
                </div>
                <SettingsSelect
                  value={settings.noteDistillOutputLanguage}
                  onChange={(event) => onSettingChange('noteDistillOutputLanguage', event.target.value)}
                >
                  <option value="follow-excerpt">{l('跟随原文摘录语言', 'Follow Excerpt Language')}</option>
                  <option value="follow-ui">{l('跟随界面语言（允许英文摘录→中文笔记）', 'Follow UI Language (allows EN excerpt → ZH note)')}</option>
                  <option value="Simplified Chinese">{l('固定简体中文', 'Always Simplified Chinese')}</option>
                  <option value="English">{l('固定英文', 'Always English')}</option>
                </SettingsSelect>
              </div>
            </div>
          </SettingsField>

          <SettingsField
            label={l('侧边会话快捷模板（/ 指令）', 'Sidechat Quick Templates (/ Commands)')}
            description={l(
              '在侧边问答输入框键入 `/` 可快速触发这些模板，支持自定义增删改或一键恢复默认。',
              'Type `/` in the sidechat composer to invoke these prompt templates. Add, edit, remove, or restore defaults anytime.',
            )}
          >
            <div className="space-y-2.5">
              {(settings.qaQuickTemplates ?? []).map((tpl, idx) => (
                <div
                  key={tpl.id}
                  className="space-y-2 rounded-2xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3"
                >
                  <div className="grid gap-2 sm:grid-cols-[140px_1fr_auto]">
                    <SettingsInput
                      value={tpl.command}
                      onChange={(event) => {
                        const raw = event.target.value.trim();
                        const cmd = raw ? (raw.startsWith('/') ? raw : `/${raw}`) : '/';
                        const next = settings.qaQuickTemplates.map((item, i) =>
                          i === idx ? { ...item, command: cmd } : item,
                        );
                        onSettingChange('qaQuickTemplates', next);
                      }}
                      placeholder="/command"
                    />
                    <SettingsInput
                      value={tpl.label}
                      onChange={(event) => {
                        const next = settings.qaQuickTemplates.map((item, i) =>
                          i === idx ? { ...item, label: event.target.value } : item,
                        );
                        onSettingChange('qaQuickTemplates', next);
                      }}
                      placeholder={l('模板名称', 'Template label')}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        const next = settings.qaQuickTemplates.filter((_, i) => i !== idx);
                        onSettingChange('qaQuickTemplates', next);
                      }}
                      className="rounded-xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs font-medium text-[var(--pq-danger)] transition hover:opacity-85"
                    >
                      {l('删除', 'Delete')}
                    </button>
                  </div>
                  <SettingsTextarea
                    rows={2}
                    value={tpl.prompt}
                    onChange={(event) => {
                      const next = settings.qaQuickTemplates.map((item, i) =>
                        i === idx ? { ...item, prompt: event.target.value } : item,
                      );
                      onSettingChange('qaQuickTemplates', next);
                    }}
                    placeholder={l('输入发送给问答模型的模板提示词…', 'Enter the prompt text to insert or send...')}
                  />
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const nextIndex = (settings.qaQuickTemplates?.length ?? 0) + 1;
                    onSettingChange('qaQuickTemplates', [
                      ...(settings.qaQuickTemplates ?? []),
                      {
                        id: `custom-tpl-${Date.now()}`,
                        command: `/custom${nextIndex}`,
                        label: l(`自定义模板 ${nextIndex}`, `Custom Template ${nextIndex}`),
                        prompt: l('请基于当前论文证据回答：', 'Answer based on the current paper evidence:'),
                      },
                    ]);
                  }}
                  className="rounded-xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-3 py-2 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                >
                  {l('新增快捷模板', 'Add Quick Template')}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    onSettingChange(
                      'qaQuickTemplates',
                      DEFAULT_QA_QUICK_TEMPLATES.map((item) => ({ ...item })),
                    )
                  }
                  className="rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)]"
                >
                  {l('恢复默认模板', 'Restore Defaults')}
                </button>
              </div>
            </div>
          </SettingsField>
        </>
      ) : null}
    </div>
  );
}
