import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpenText,
  Cpu,
  Database,
  Eye,
  EyeOff,
  FolderOpen,
  Languages,
  Library,
  Loader2,
  MessageSquareText,
  RefreshCw,
  ScanText,
  Settings2,
  Wrench,
} from 'lucide-react';
import clsx from 'clsx';

import * as desktopService from '../../services/desktop';
import {
  getNotesVaultSettings,
  updateNotesVaultSettings,
} from '../../services/notes';
import { noteErrorMessage } from '../notes/notesText';
import { formatFileSize } from '../../utils/files';
import type {
  PathAuthorizationStatus,
  PathAuthorizationStatusEntry,
} from '../../services/desktop';
import { testRagEmbeddingEndpoint } from '../../services/rag';
import { mineruApiRequiresToken } from '../../services/mineru';
import { resolveSummaryOutputLanguage } from '../../services/summarySource';
import { translateTextMicrosoftFree } from '../../services/translation';
import type { LibraryImportMode, LibrarySettings } from '../../types/library';
import type { ReaderSettings } from '../../types/reader';
import {
  DEFAULT_QA_QUICK_TEMPLATES,
  RERANK_PROVIDER_PRESETS,
  buildLanguageOptions,
  buildMineruLanguageOptions,
  buildQaSourceOptions,
  buildRagSourceOptions,
  buildRerankProviderOptions,
  buildSummaryLanguageOptions,
  buildSummarySourceOptions,
  clampBatchConcurrency,
  normalizeRerankProvider,
  normalizeRerankTopN,
  parseMineruTokens,
  resolveModelPreset,
} from './readerShared';
import {
  BatchProgressCard,
  SettingsField,
  SettingsGroup,
  SettingsInput,
  SettingsOptionGroup,
  SettingsRow,
  SettingsSelect,
  SettingsTextarea,
  ToggleRow,
} from '../../app/settings/settingsPrimitives';
import { BackupTransferSection } from '../../app/settings/BackupTransferSection';
import { AuthorizedFoldersSection } from '../../app/settings/AuthorizedFoldersSection';
import { StorageGovernanceSection } from '../../app/settings/StorageGovernanceSection';
import { ReaderPreferencesModelsSection } from './readerPreferencesModelsSection';
import PdfNamingSettingsSection from './PdfNamingSettingsSection';
import { McpSettingsSection } from '../../app/settings/McpSettingsSection';
import { UpdateSettingsSection } from '../../app/settings/UpdateSettingsSection';
import { resolveEffectiveMineruCacheDir } from '../../services/storageGovernance';
import { useThemeStore } from '../../stores/useThemeStore';
import { Button, IconButton } from '../../ui/button';
import { confirmAction } from '../../ui/confirmHost';
import { toast } from '../../ui/toast';
import type {
  PreferencesSectionKey,
  ReaderPreferencesLocalizer,
  ReaderPreferencesSectionDescriptor,
  ReaderPreferencesWindowProps,
} from './readerPreferencesTypes';
import {
  parseCustomResearchSkillsImport,
  serializeCustomResearchSkillsExport,
  validateCustomResearchSkillsList,
} from '../../shared/qaResearchSkills.cjs';
import type { QaResearchSkill } from '../../types/reader';

interface ReaderPreferencesContentProps extends Omit<ReaderPreferencesWindowProps, 'open' | 'onClose' | 'preferredSection'> {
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
type AuthorizationField = 'storageDir' | 'translatedPdfDir' | 'mineruCacheDir' | 'notesVaultDir';

interface CustomResearchSkillDraftEntry {
  clientKey: string;
  skill: QaResearchSkill;
}

let customSkillClientKeyCounter = 0;

function createCustomSkillClientKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `custom-skill-${globalThis.crypto.randomUUID()}`;
  }
  customSkillClientKeyCounter += 1;
  return `custom-skill-${Date.now()}-${customSkillClientKeyCounter}`;
}

function createCustomSkillDraftEntries(
  skills: QaResearchSkill[],
  previous: CustomResearchSkillDraftEntry[] = [],
): CustomResearchSkillDraftEntry[] {
  const usedKeys = new Set<string>();
  const previousById = new Map<string, string[]>();

  for (const entry of previous) {
    const queue = previousById.get(entry.skill.id);
    if (queue) {
      queue.push(entry.clientKey);
    } else {
      previousById.set(entry.skill.id, [entry.clientKey]);
    }
  }

  return skills.map((skill, index) => {
    const matchingQueue = previousById.get(skill.id);
    let clientKey = matchingQueue?.shift();
    if (clientKey && usedKeys.has(clientKey)) {
      clientKey = undefined;
    }
    if (!clientKey && previous.length === skills.length) {
      const positionalKey = previous[index]?.clientKey;
      if (positionalKey && !usedKeys.has(positionalKey)) {
        clientKey = positionalKey;
      }
    }
    if (!clientKey) {
      clientKey = createCustomSkillClientKey();
    }
    usedKeys.add(clientKey);
    return { clientKey, skill };
  });
}

/** 默认目录由应用按需创建；只有显式配置的目录缺失时才提示重新选择。 */
function shouldWarnAboutPath(status: AuthorizationWarningStatus): status is PathAuthorizationStatusEntry {
  if (!status || !status.path) return false;
  if (!status.authorized) return true;
  return status.reason !== 'default' && !status.exists;
}

/**
 * 升级后自定义 MinerU/译版/笔记 Vault 目录没有授权记录时的提示。
 * 重新选择走既有 select_directory（主进程会登记读写授权），成功后写回设置。
 */
function PathAuthorizationWarning({
  status,
  error,
  unauthorizedMessage,
  disabled = false,
  l,
  onSelect,
}: {
  status: AuthorizationWarningStatus;
  error?: string;
  unauthorizedMessage?: string;
  disabled?: boolean;
  l: ReaderPreferencesLocalizer;
  onSelect: () => void;
}) {
  if (!shouldWarnAboutPath(status) && !error) return null;

  return (
    <div
      role="alert"
      className="mt-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          {status && !status.authorized
            ? (unauthorizedMessage ?? l(
                '该目录尚未获得授权，解析或保存会失败。请重新选择目录以授权。',
                'This folder is not authorized yet; parsing or saving will fail. Select it again to grant access.',
              ))
            : l('该目录不存在。请重新选择目录。', 'This folder does not exist. Select it again.')}
        </span>
        <button
          type="button"
          onClick={onSelect}
          disabled={disabled}
          className="pq-button px-2.5 py-1 text-xs"
        >
          <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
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
  const workspaceGroup = l('常规与文库', 'Workspace');
  const aiGroup = l('解析与 AI', 'Parsing & AI');
  const systemGroup = l('数据与系统', 'Data & System');

  return [
    {
      key: 'general',
      group: workspaceGroup,
      title: l('通用', 'General'),
      description: l(
        '语言、笔记同步与基础应用行为',
        'Language, notes sync, and basic application behavior',
      ),
      icon: <Settings2 className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'library',
      group: workspaceGroup,
      title: l('文库与 Zotero', 'Library & Zotero'),
      description: l('存储目录、导入规则、元数据源与 Zotero 同步', 'Storage paths, import rules, metadata sources, and Zotero sync'),
      icon: <Library className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'reading',
      group: workspaceGroup,
      title: l('阅读显示', 'Reader Display'),
      description: l(
        '字体排版、滚动联动、阅读热力与结构块显示',
        'Typography, linked scrolling, reading heat, and block display',
      ),
      icon: <BookOpenText className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'models',
      group: aiGroup,
      title: l('AI 模型', 'AI Models'),
      description: l(
        '模型预设、功能角色绑定、Embedding 与检索重排',
        'Model presets, role bindings, embedding, and reranking',
      ),
      icon: <Cpu className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'mineru',
      group: aiGroup,
      title: l('文档解析', 'Document Parsing'),
      description: l(
        'MinerU 接口凭证、默认解析参数、缓存与批量任务',
        'MinerU credentials, default parse parameters, cache, and batch jobs',
      ),
      icon: <ScanText className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'translation',
      group: aiGroup,
      title: l('翻译', 'Translation'),
      description: l(
        '全文翻译、划词翻译、吞吐限制与领域术语表',
        'Full translation, selection translation, throughput, and glossary rules',
      ),
      icon: <Languages className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'summaryQa',
      group: aiGroup,
      title: l('概览与问答', 'Overview & QA'),
      description: l(
        '论文概览、本地 RAG 检索、补充指令与快捷模板',
        'Paper overview, local RAG retrieval, instructions, and quick templates',
      ),
      icon: <MessageSquareText className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'storage',
      group: systemGroup,
      title: l('存储治理', 'Storage Governance'),
      description: l(
        '审计 RAG 索引、MinerU 缓存、PDF 资产与本地缓存占用并安全回收空间',
        'Audit RAG indexes, MinerU cache, PDF assets, and browser storage with safe reclaim',
      ),
      icon: <Database className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'backup',
      group: systemGroup,
      title: l('备份与迁移', 'Backup & Transfer'),
      description: l(
        '导出加密备份包、迁移数据或回滚到导入前版本',
        'Export encrypted backups, migrate data, or roll back to a previous version',
      ),
      icon: <Archive className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'mcp',
      group: systemGroup,
      title: l('MCP 服务', 'MCP Service'),
      description: l(
        '安装版知识库服务路径与外部 Agent 配置',
        'Installed knowledge service path and external agent config',
      ),
      icon: <Wrench className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'updates',
      group: systemGroup,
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
  settingsState: {
    settings,
    onSettingChange,
    onRepairMineruCacheImages,
    onSelectMineruCacheDir,
    onSelectRemotePdfDownloadDir,
  },
  libraryContext: {
    librarySettings,
    zoteroLocalDataDir,
    openAlexApiKey,
    zoteroApiKey,
    zoteroUserId,
    libraryLoading,
    onNativeLibrarySettingsChange,
    onSelectLibraryStorageDir,
    onSelectTranslatedPdfStorageDir,
    onZoteroLocalDataDirChange,
    onOpenAlexApiKeyChange,
    onZoteroApiKeyChange,
    onZoteroUserIdChange,
    onDetectLocalZotero,
    onSelectLocalZoteroDir,
    onReloadLocalZotero,
    onImportLocalZotero,
    onEnrichAllLibraryMetadata,
  },
  modelSettings: {
    mineruApiToken,
    embeddingApiKey,
    rerankApiKey = '',
    qaModelPresets,
    onMineruApiTokenChange,
    onEmbeddingApiKeyChange,
    onRerankApiKeyChange,
    onListLlmModels,
    onTestLlmConnection,
    onQaModelPresetAdd,
    onQaModelPresetRemove,
    onQaModelPresetChange,
  },
  translationState: {
    translationApiKey,
    retainPdfCredentials,
    onRetainPdfCredentialChange,
    translating = false,
    translatedCount = 0,
    onTranslate,
    onCancelTranslate,
    onClearTranslations,
  },
  batchActions: {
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
  },
  ragState: {
    ragIndexAvailable = false,
    ragIndexOverview,
    ragIndexPaused = false,
    ragIndexProgress,
    ragIndexRunning = false,
    ragCheckingParseUpdated = false,
    ragStorageStats,
    ragCompacting = false,
    onBatchRagIndex,
    onCheckParseUpdatedRagIndexes,
    onToggleRagIndexPause,
    onCancelRagIndex,
    onCompactRagStorage,
  },
}: ReaderPreferencesContentProps) {
  const themeMode = useThemeStore((state) => state.mode);
  const setThemeMode = useThemeStore((state) => state.setMode);
  const languageOptions = buildLanguageOptions(settings.uiLanguage);
  const mineruLanguageOptions = buildMineruLanguageOptions(settings.uiLanguage);
  const summaryLanguageOptions = buildSummaryLanguageOptions(settings.uiLanguage);
  const summarySourceOptions = buildSummarySourceOptions(settings.uiLanguage);
  const qaSourceOptions = buildQaSourceOptions(settings.uiLanguage);
  const ragSourceOptions = buildRagSourceOptions(settings.uiLanguage);
  const rerankProviderOptions = buildRerankProviderOptions(settings.uiLanguage);
  const rerankEnabled = settings.rerankEnabled === true;
  const rerankProvider = normalizeRerankProvider(settings.rerankProvider);
  const rerankBaseUrl = settings.rerankBaseUrl ?? '';
  const rerankModel = settings.rerankModel ?? '';
  const rerankTopN = normalizeRerankTopN(settings.rerankTopN);
  const rerankLlmFallbackEnabled = settings.rerankLlmFallbackEnabled === true;
  const rerankProviderPreset = RERANK_PROVIDER_PRESETS[rerankProvider];
  const effectiveRerankBaseUrl = rerankBaseUrl.trim() || rerankProviderPreset.defaultBaseUrl;
  const effectiveRerankModel = rerankModel.trim() || rerankProviderPreset.defaultModel;
  const rerankApiConfigured = Boolean(
    effectiveRerankBaseUrl &&
    effectiveRerankModel &&
    (rerankProvider === 'custom' || rerankApiKey.trim()),
  );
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

  const [notesVaultDir, setNotesVaultDir] = useState('');
  const [notesVaultBusy, setNotesVaultBusy] = useState(false);
  const [authorizationStatus, setAuthorizationStatus] = useState<PathAuthorizationStatus | null>(null);
  const [authorizationError, setAuthorizationError] = useState<{
    field: AuthorizationField;
    message: string;
  } | null>(null);
  const authorizationRequestRef = useRef(0);

  useEffect(() => {
    if (activeSection !== 'general') return undefined;
    let cancelled = false;
    void getNotesVaultSettings()
      .then((vault) => {
        if (!cancelled) setNotesVaultDir(vault.dir ?? '');
      })
      .catch(() => {
        // 读取失败时保持当前显示，不阻塞其它通用设置。
      });
    return () => {
      cancelled = true;
    };
  }, [activeSection]);

  const refreshAuthorizationStatus = useCallback(async () => {
    const requestId = authorizationRequestRef.current + 1;
    authorizationRequestRef.current = requestId;

    try {
      const nextStatus = await desktopService.getPathAuthorizationStatus();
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
    if (activeSection !== 'general' && activeSection !== 'library' && activeSection !== 'mineru') return;

    void refreshAuthorizationStatus();
  }, [
    activeSection,
    refreshAuthorizationStatus,
    settings.mineruCacheDir,
    activeLibrarySettings.storageDir,
    activeLibrarySettings.translatedPdfDir,
    notesVaultDir,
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
        message: field === 'notesVaultDir'
          ? noteErrorMessage(nextError, l)
          : nextError instanceof Error
            ? nextError.message
            : l('重新选择目录失败', 'Failed to select the directory'),
      });
    } finally {
      await refreshAuthorizationStatus();
    }
  }, [l, refreshAuthorizationStatus]);

  const handleSelectNotesVaultDir = useCallback(async () => {
    if (notesVaultBusy) return;
    setNotesVaultBusy(true);
    try {
      const selected = await desktopService.selectDirectory(
        l(
          '选择或重新授权笔记 vault 目录（可指向 Obsidian 库）',
          'Select or re-authorize a notes vault folder (an Obsidian vault works too)',
        ),
      );
      if (!selected) return;
      const saved = await updateNotesVaultSettings({ dir: selected });
      setNotesVaultDir(saved.dir);
    } finally {
      setNotesVaultBusy(false);
    }
  }, [l, notesVaultBusy]);

  const handleUnbindNotesVaultDir = useCallback(async () => {
    if (notesVaultBusy) return;
    setNotesVaultBusy(true);
    setAuthorizationError(null);
    try {
      const saved = await updateNotesVaultSettings({ dir: '' });
      setNotesVaultDir(saved.dir);
    } catch (nextError) {
      setAuthorizationError({
        field: 'notesVaultDir',
        message: noteErrorMessage(nextError, l),
      });
    } finally {
      setNotesVaultBusy(false);
      await refreshAuthorizationStatus();
    }
  }, [l, notesVaultBusy, refreshAuthorizationStatus]);

  const [embeddingTestState, setEmbeddingTestState] = useState<{
    status: 'idle' | 'testing' | 'ok' | 'fail';
    message: string;
    detectedDimensions: number | null;
  }>({ status: 'idle', message: '', detectedDimensions: null });
  const [rerankTestState, setRerankTestState] = useState<{
    status: 'idle' | 'testing' | 'ok' | 'fail';
    message: string;
  }>({ status: 'idle', message: '' });
  const [showRerankApiKey, setShowRerankApiKey] = useState(false);
  const [msTranslateTestState, setMsTranslateTestState] = useState<{
    status: 'idle' | 'testing' | 'ok' | 'fail';
    message: string;
  }>({ status: 'idle', message: '' });
  const [showMineruTokens, setShowMineruTokens] = useState(false);
  const [mineruCachePruneBusy, setMineruCachePruneBusy] = useState(false);
  const [defaultMineruCacheDir, setDefaultMineruCacheDir] = useState('');

  useEffect(() => {
    if (activeSection !== 'mineru' || settings.mineruCacheDir.trim()) {
      return undefined;
    }
    let cancelled = false;
    void resolveEffectiveMineruCacheDir('').then((resolved) => {
      if (!cancelled && resolved) {
        setDefaultMineruCacheDir(resolved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeSection, settings.mineruCacheDir]);

  const customMineruCacheDir = settings.mineruCacheDir.trim();
  const resolvedDefaultMineruCacheDir =
    authorizationStatus?.mineruCacheDir?.path?.trim() || defaultMineruCacheDir.trim();
  const effectiveMineruCacheDir = customMineruCacheDir || resolvedDefaultMineruCacheDir;
  const effectiveMineruCacheAvailable = customMineruCacheDir
    ? (authorizationStatus?.mineruCacheDir?.path?.trim() === customMineruCacheDir
        ? authorizationStatus.mineruCacheDir.exists
        : true)
    : authorizationStatus?.mineruCacheDir
      ? Boolean(authorizationStatus.mineruCacheDir.path?.trim() && authorizationStatus.mineruCacheDir.exists)
      : Boolean(defaultMineruCacheDir.trim());
  const [customSkillsImportText, setCustomSkillsImportText] = useState('');
  const [customSkillsImportError, setCustomSkillsImportError] = useState('');
  const [customSkillsDraftEntries, setCustomSkillsDraftEntries] = useState<CustomResearchSkillDraftEntry[]>(() =>
    createCustomSkillDraftEntries(settings.qaCustomResearchSkills ?? []),
  );
  const customSkillsDirtyRef = useRef(false);
  const lastSyncedCustomSkillsJsonRef = useRef(JSON.stringify(settings.qaCustomResearchSkills ?? []));
  const lastCommittedCustomSkillsJsonRef = useRef<string | null>(null);
  const customSkillsDrafts = useMemo(
    () => customSkillsDraftEntries.map((entry) => entry.skill),
    [customSkillsDraftEntries],
  );
  const mineruTokens = parseMineruTokens(mineruApiToken);
  const mineruNeedsToken = mineruApiRequiresToken(settings.mineruApiBaseUrl);

  const handleTestMicrosoftTranslate = useCallback(async () => {
    setMsTranslateTestState({
      status: 'testing',
      message: l('正在测试微软免费翻译连通性…', 'Testing Microsoft Free Translate connection...'),
    });
    const startedAt = Date.now();
    try {
      const translated = (
        await translateTextMicrosoftFree({
          sourceLanguage: 'English',
          targetLanguage: 'Chinese',
          text: 'PaperQuay translation check.',
        })
      ).trim();
      const latencyMs = Date.now() - startedAt;
      if (!translated) {
        throw new Error(l('接口返回空结果', 'Returned empty translation'));
      }
      setMsTranslateTestState({
        status: 'ok',
        message: l(
          `连通成功（${latencyMs} ms）：${translated}`,
          `Connected (${latencyMs} ms): ${translated}`,
        ),
      });
    } catch (error) {
      setMsTranslateTestState({
        status: 'fail',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }, [l]);
  useEffect(() => {
    const incoming = settings.qaCustomResearchSkills ?? [];
    const incomingJson = JSON.stringify(incoming);
    if (customSkillsDirtyRef.current) {
      return;
    }
    if (incomingJson === lastCommittedCustomSkillsJsonRef.current) {
      lastCommittedCustomSkillsJsonRef.current = null;
      lastSyncedCustomSkillsJsonRef.current = incomingJson;
      return;
    }
    if (incomingJson === lastSyncedCustomSkillsJsonRef.current) {
      return;
    }
    lastCommittedCustomSkillsJsonRef.current = null;
    lastSyncedCustomSkillsJsonRef.current = incomingJson;
    setCustomSkillsDraftEntries((current) => createCustomSkillDraftEntries(incoming, current));
  }, [settings.qaCustomResearchSkills]);
  const customSkillsValidation = useMemo(
    () => validateCustomResearchSkillsList(customSkillsDrafts, settings.qaQuickTemplates ?? []),
    [customSkillsDrafts, settings.qaQuickTemplates],
  );
  const updateCustomSkills = (nextEntries: CustomResearchSkillDraftEntry[]) => {
    setCustomSkillsDraftEntries(nextEntries);
    const nextSkills = nextEntries.map((entry) => entry.skill);
    const result = validateCustomResearchSkillsList(nextSkills, settings.qaQuickTemplates ?? []);
    if (result.ok) {
      customSkillsDirtyRef.current = false;
      lastCommittedCustomSkillsJsonRef.current = JSON.stringify(result.skills);
      setCustomSkillsImportError('');
      onSettingChange('qaCustomResearchSkills', result.skills as ReaderSettings['qaCustomResearchSkills']);
    } else {
      customSkillsDirtyRef.current = true;
    }
  };
  const updateCustomSkillEntry = (clientKey: string, patch: Partial<QaResearchSkill>) => {
    updateCustomSkills(
      customSkillsDraftEntries.map((entry) =>
        entry.clientKey === clientKey ? { ...entry, skill: { ...entry.skill, ...patch } } : entry,
      ),
    );
  };
  const addCustomSkill = () => {
    const next: QaResearchSkill = {
      id: `custom-${Date.now()}`,
      command: `/research-${(customSkillsDraftEntries.length + 1).toString(36)}`,
      label: l('新科研模式', 'New research mode'),
      labelEn: 'New research mode',
      summary: '',
      version: '1.0.0',
      allowedScopes: ['current'],
      recommendedRetrievalMode: 'single',
      minLocatorLevel: 'structure-grounded',
      noteExportPageKind: 'qa',
      outputMode: 'markdown',
      promptDelta: '',
      custom: true,
    };
    customSkillsDirtyRef.current = true;
    setCustomSkillsDraftEntries((current) => [
      ...current,
      { clientKey: createCustomSkillClientKey(), skill: next },
    ]);
  };
  const importCustomSkills = (text: string) => {
    const result = parseCustomResearchSkillsImport(text, settings.qaQuickTemplates ?? []);
    if (!result.ok) {
      setCustomSkillsImportError(result.errors.join('；'));
      return;
    }
    const importedSkills = result.skills as QaResearchSkill[];
    customSkillsDirtyRef.current = false;
    lastCommittedCustomSkillsJsonRef.current = JSON.stringify(importedSkills);
    setCustomSkillsImportError('');
    setCustomSkillsImportText('');
    setCustomSkillsDraftEntries(createCustomSkillDraftEntries(importedSkills));
    onSettingChange('qaCustomResearchSkills', importedSkills as ReaderSettings['qaCustomResearchSkills']);
  };
  const exportCustomSkills = (format: 'json' | 'yaml') => {
    try {
      const body = serializeCustomResearchSkillsExport(customSkillsDrafts, format);
      const blob = new Blob([body], { type: format === 'yaml' ? 'text/yaml' : 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `paperquay-research-skills.${format}`;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      setCustomSkillsImportError(error instanceof Error ? error.message : String(error));
    }
  };
  const embeddingConfigured = Boolean(
    settings.embeddingBaseUrl.trim() && settings.embeddingModel.trim() && embeddingApiKey.trim(),
  );
  const handleTestEmbeddingConnection = async () => {
    setEmbeddingTestState({
      status: 'testing',
      message: l('正在测试 Embedding 接口连接…', 'Testing the embedding endpoint...'),
      detectedDimensions: null,
    });

    try {
      const result = await testRagEmbeddingEndpoint({
        baseUrl: settings.embeddingBaseUrl,
        apiKey: embeddingApiKey.trim(),
        model: settings.embeddingModel,
        dimensions: settings.embeddingDimensions,
        timeoutSeconds: settings.embeddingRequestTimeoutSeconds,
      });

      const detectedDimensions =
        result.ok && typeof result.dimensions === 'number' && Number.isFinite(result.dimensions)
          ? result.dimensions
          : null;

      setEmbeddingTestState({
        status: result.ok ? 'ok' : 'fail',
        message: result.ok
          ? l(
            `连接成功：${result.model} 返回 ${result.dimensions} 维向量，耗时 ${result.latencyMs}ms。`,
            `Connected: ${result.model} returned a ${result.dimensions}-dim vector in ${result.latencyMs}ms.`,
          )
          : l('接口已响应，但未返回有效向量。', 'The endpoint responded without a valid vector.'),
        detectedDimensions,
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
        detectedDimensions: null,
      });
    }
  };

  const handleTestRerankConnection = async () => {
    setRerankTestState({
      status: 'testing',
      message: l('正在测试重排接口连通性…', 'Testing the reranker endpoint...'),
    });

    try {
      if (typeof desktopService.testRagRerankEndpoint !== 'function') {
        throw new Error(l('当前环境未提供重排接口测试通道。', 'Rerank endpoint test command is unavailable.'));
      }

      const result = await desktopService.testRagRerankEndpoint({
        provider: rerankProvider,
        baseUrl: effectiveRerankBaseUrl,
        apiKey: rerankApiKey.trim(),
        model: effectiveRerankModel,
      });

      const latencyPart =
        typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs)
          ? ` (${Math.round(result.latencyMs)} ms)`
          : '';
      const resolvedModel = result.model?.trim() || effectiveRerankModel;
      const detail = result.message?.trim();

      if (result.ok) {
        setRerankTestState({
          status: 'ok',
          message: detail
            ? l(`连接成功${latencyPart}：${detail}`, `Connected${latencyPart}: ${detail}`)
            : l(`连接成功：${resolvedModel}${latencyPart}`, `Connected: ${resolvedModel}${latencyPart}`),
        });
      } else {
        setRerankTestState({
          status: 'fail',
          message: l(
            `连接失败：${detail || '接口未返回有效重排结果。'}`,
            `Failed: ${detail || 'The endpoint did not return valid rerank results.'}`,
          ),
        });
      }
    } catch (testError) {
      const rawMessage = testError instanceof Error ? testError.message : String(testError);
      setRerankTestState({
        status: 'fail',
        message: l(`连接失败：${rawMessage}`, `Failed: ${rawMessage}`),
      });
    }
  };

  const handlePruneMineruCache = async () => {
    if (mineruCachePruneBusy) return;
    const rootDir =
      effectiveMineruCacheDir || (await resolveEffectiveMineruCacheDir(settings.mineruCacheDir));
    if (!rootDir) return;
    setMineruCachePruneBusy(true);
    try {
      const preview = await desktopService.pruneMineruCacheOrphans(rootDir, true);
      if (preview.orphanCount === 0) {
        toast({ tone: 'info', message: l('未发现重复的 MinerU 历史缓存文件', 'No duplicate legacy MinerU cache files found') });
        return;
      }

      const reclaimable = formatFileSize(preview.reclaimableBytes);
      const confirmed = await confirmAction({
        title: l('清理冗余 MinerU 缓存？', 'Prune redundant MinerU cache files?'),
        description: l(
          `扫描 ${preview.scannedDirs} 个缓存目录，在 ${preview.affectedDirs} 个目录中发现 ${preview.orphanCount} 个旧副本，可回收约 ${reclaimable}。`,
          `Scanned ${preview.scannedDirs} cache directories. Found ${preview.orphanCount} older duplicates in ${preview.affectedDirs} directories, reclaiming about ${reclaimable}.`,
        ),
        confirmLabel: l(`清理 ${preview.orphanCount} 个文件`, `Prune ${preview.orphanCount} files`),
        danger: true,
      });
      if (!confirmed) return;

      const result = await desktopService.pruneMineruCacheOrphans(rootDir, false);
      toast({
        tone: result.failedCount > 0 ? 'info' : 'success',
        message: l(
          `已清理 ${result.deletedCount} 个文件，释放 ${formatFileSize(result.freedBytes)}${result.failedCount ? `；${result.failedCount} 个文件未能删除` : ''}`,
          `Pruned ${result.deletedCount} files and freed ${formatFileSize(result.freedBytes)}${result.failedCount ? `; ${result.failedCount} could not be deleted` : ''}`,
        ),
      });
    } catch (error) {
      toast({
        tone: 'error',
        message: error instanceof Error ? error.message : l('扫描缓存失败', 'Failed to scan the cache'),
      });
    } finally {
      setMineruCachePruneBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      {activeSection === 'general' ? (
        <>
          <SettingsGroup
            title={l('界面与语言', 'Interface & Language')}
            description={l(
              '控制主界面与设置窗口的显示语言。',
              'Control the display language across the main workspace and settings.',
            )}
          >
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-ui-language"
              label={l('软件语言', 'Software Language')}
              description={l(
                '切换后，主界面与设置界面会同步切换中英文。',
                'Switch the main interface and settings between Chinese and English.',
              )}
              controlClassName="sm:w-48"
            >
              <SettingsSelect
                id="pq-pref-ui-language"
                value={settings.uiLanguage}
                onChange={(event) =>
                  onSettingChange('uiLanguage', event.target.value as ReaderSettings['uiLanguage'])
                }
              >
                <option value="zh-CN">简体中文</option>
                <option value="en-US">English</option>
              </SettingsSelect>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('主题', 'Theme')}
            description={l(
              '选择浅色、深色或跟随操作系统的外观。',
              'Choose a light, dark, or operating-system-synced appearance.',
            )}
          >
            <SettingsRow
              label={l('界面主题', 'Interface theme')}
              description={l(
                '跟随系统时会根据操作系统的浅色或深色设置自动切换。',
                'Follow System switches automatically with your operating system preference.',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('界面主题', 'Interface theme')}
                columns={2}
                value={themeMode}
                onChange={setThemeMode}
                options={[
                  { value: 'light', label: l('浅色', 'Light') },
                  { value: 'dark', label: l('深色', 'Dark') },
                  { value: 'system', label: l('跟随系统', 'Follow System') },
                ]}
              />
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('笔记与 Vault', 'Notes & Vault')}
            description={l(
              '配置笔记 Vault 目录、同步节奏与默认文献引用格式。',
              'Configure the notes Vault folder, sync cadence, and default bibliography citation format.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-notes-vault-dir"
              label={l('笔记 Vault 目录', 'Notes Vault Directory')}
              description={l(
                '用于与本机 Markdown 文件夹或 Obsidian 库双向同步笔记；更换或升级后需通过目录选择框重新授权。',
                'Local folder or Obsidian vault for two-way Markdown note sync. Re-select via the directory picker after moving or upgrading to authorize access.',
              )}
            >
              <SettingsInput
                id="pq-pref-notes-vault-dir"
                value={notesVaultDir}
                readOnly
                placeholder={l(
                  '尚未配置笔记 Vault 目录（点击下方按钮选择）',
                  'No notes vault folder configured yet (click below to choose)',
                )}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void selectDirectoryAndRefresh(handleSelectNotesVaultDir, 'notesVaultDir')}
                  disabled={notesVaultBusy}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {notesVaultDir
                    ? l('更换目录', 'Change Directory')
                    : l('选择目录', 'Select Directory')}
                </button>
                {notesVaultDir ? (
                  <button
                    type="button"
                    onClick={() => void handleUnbindNotesVaultDir()}
                    disabled={notesVaultBusy}
                    className="pq-button px-3 py-1.5 text-xs"
                  >
                    {l('解绑目录', 'Unbind Directory')}
                  </button>
                ) : null}
              </div>
              {notesVaultDir ? (
                <PathAuthorizationWarning
                  status={authorizationStatus?.notesVaultDir}
                  error={authorizationError?.field === 'notesVaultDir' ? authorizationError.message : undefined}
                  unauthorizedMessage={l(
                    '该目录尚未获得授权，笔记 Vault 同步会失败。请重新选择目录以授权。',
                    'This folder is not authorized yet; notes vault sync will fail. Select it again to grant access.',
                  )}
                  disabled={notesVaultBusy}
                  l={l}
                  onSelect={() => void selectDirectoryAndRefresh(handleSelectNotesVaultDir, 'notesVaultDir')}
                />
              ) : authorizationError?.field === 'notesVaultDir' ? (
                <p role="alert" className="mt-1 text-xs text-[var(--pq-danger)]">
                  {authorizationError.message}
                </p>
              ) : null}
            </SettingsRow>
            <ToggleRow
              embedded
              title={l('定时自动同步 Vault', 'Schedule Vault Sync')}
              description={l(
                '关闭时仅手动触发；开启后按设定间隔自动检查并同步，不使用操作系统文件监听。',
                'Manual only when off; checks and syncs on the interval below without an OS file watcher.',
              )}
              checked={settings.notesVaultAutoSyncEnabled}
              onChange={(checked) => onSettingChange('notesVaultAutoSyncEnabled', checked)}
            />
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-vault-interval"
              label={l('同步间隔', 'Sync interval')}
              description={l('允许范围 15–60 分钟（步长 5 分钟）。', 'Allowed range: 15–60 minutes (5-minute steps).')}
              controlClassName="sm:w-40"
            >
              <span className="pq-input flex items-center px-3">
                <input
                  id="pq-pref-vault-interval"
                  type="number"
                  min={15}
                  max={60}
                  step={5}
                  value={settings.notesVaultAutoSyncIntervalMinutes}
                  onChange={(event) =>
                    onSettingChange('notesVaultAutoSyncIntervalMinutes', Number(event.target.value))
                  }
                  className="min-w-0 flex-1 appearance-none bg-transparent py-2 text-[13px] text-[var(--pq-text)] outline-none [&::-webkit-inner-spin-button]:hidden [&::-webkit-outer-spin-button]:hidden"
                />
                <span className="shrink-0 pl-1 text-xs text-[var(--pq-text-muted)]">
                  {l('分钟', 'min')}
                </span>
              </span>
            </SettingsRow>
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-citation-style"
              label={l('引用格式', 'Citation style')}
              description={l('插入笔记参考文献列表时使用的默认格式。', 'Default style used when inserting bibliography entries in notes.')}
              controlClassName="sm:w-48"
            >
              <SettingsSelect
                id="pq-pref-citation-style"
                value={settings.noteCitationStyle}
                onChange={(event) =>
                  onSettingChange('noteCitationStyle', event.target.value as ReaderSettings['noteCitationStyle'])
                }
              >
                <option value="gbt7714">GB/T 7714</option>
                <option value="apa7">APA 7</option>
                <option value="ieee">IEEE</option>
              </SettingsSelect>
            </SettingsRow>
          </SettingsGroup>
        </>
      ) : null}

      {activeSection === 'library' ? (
        <>
          <SettingsGroup
            title={l('存储目录', 'Storage Directories')}
            description={l(
              '集中管理导入的文献 PDF 与附加译文 PDF 的本机目录。',
              'Manage local directories for imported PDFs and attached translated PDFs.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-storage-dir"
              label={l('默认文献存储文件夹', 'Default paper storage folder')}
              description={l(
                '复制或移动导入 PDF 时，文件会进入这个文件夹；保留原路径模式不会复制文件。',
                'When import mode is copy or move, PDFs are placed here. Keep-path mode does not copy files.',
              )}
            >
              <SettingsInput
                id="pq-pref-storage-dir"
                value={activeLibrarySettings.storageDir}
                onChange={(event) => updateLibrarySetting('storageDir', event.target.value)}
                placeholder={l('选择一个用于集中管理 PDF 的本地文件夹', 'Choose a local folder for managed PDFs')}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void selectDirectoryAndRefresh(onSelectLibraryStorageDir, 'storageDir')}
                  disabled={libraryLoading}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {l('选择目录', 'Select Directory')}
                </button>
                <button
                  type="button"
                  onClick={onEnrichAllLibraryMetadata}
                  disabled={libraryLoading}
                  className="pq-button-primary px-3 py-1.5 text-xs"
                >
                  <Database className="h-3.5 w-3.5" strokeWidth={1.8} />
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
            </SettingsRow>

            <SettingsRow
              htmlFor="pq-pref-translated-pdf-dir"
              label={l('统一译文 PDF 存放文件夹', 'Unified translated PDF folder')}
              description={l(
                '附加的翻译版 PDF 会集中复制到此文件夹管理；留空时默认存放于文献库目录下的 translated-pdfs 文件夹。',
                'Attached translated PDFs are centralized in this folder; leave empty to use <library storage>/translated-pdfs by default.',
              )}
            >
              <SettingsInput
                id="pq-pref-translated-pdf-dir"
                value={activeLibrarySettings.translatedPdfDir ?? ''}
                onChange={(event) => updateLibrarySetting('translatedPdfDir', event.target.value)}
                placeholder={l('留空默认保存在 <文献库目录>/translated-pdfs', 'Leave empty to use <library storage>/translated-pdfs by default')}
              />
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => void selectDirectoryAndRefresh(onSelectTranslatedPdfStorageDir, 'translatedPdfDir')}
                  disabled={libraryLoading}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {l('选择目录', 'Select Directory')}
                </button>
                {activeLibrarySettings.translatedPdfDir ? (
                  <button
                    type="button"
                    onClick={() => updateLibrarySetting('translatedPdfDir', '')}
                    disabled={libraryLoading}
                    className="pq-button px-3 py-1.5 text-xs"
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
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('导入规则与文库显示', 'Import Rules & Library View')}
            description={l(
              '控制导入时的文件处理方式、命名规则与文库列表可视化项。',
              'Control how imported PDFs are organized, named, and displayed in the library list.',
            )}
          >
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-import-mode"
              label={l('导入文件处理', 'Import file handling')}
              description={l(
                '复制最安全；移动会整理原文件；保留原路径仅建立索引。Zotero 导入建议复制。',
                'Copy is safest; move reorganizes originals; keep path indexes without copying.',
              )}
              controlClassName="sm:w-56"
            >
              <SettingsSelect
                id="pq-pref-import-mode"
                value={activeLibrarySettings.importMode}
                onChange={(event) =>
                  updateLibrarySetting('importMode', event.target.value as LibraryImportMode)
                }
              >
                <option value="copy">{l('复制到文献库文件夹', 'Copy into library folder')}</option>
                <option value="move">{l('移动到文献库文件夹', 'Move into library folder')}</option>
                <option value="keep">{l('保留原路径', 'Keep original path')}</option>
              </SettingsSelect>
            </SettingsRow>

            <PdfNamingSettingsSection
              librarySettings={activeLibrarySettings}
              disabled={libraryLoading}
              l={l}
              onChange={(patch) => onNativeLibrarySettingsChange(patch)}
            />

            <ToggleRow
              embedded
              title={l('自动重命名 PDF', 'Automatically rename PDFs')}
              description={l('导入时按命名规则生成更稳定的文件名。', 'Generate stable filenames during import.')}
              checked={activeLibrarySettings.autoRenameFiles}
              onChange={(checked) => updateLibrarySetting('autoRenameFiles', checked)}
            />
            <ToggleRow
              embedded
              title={l('保留原始路径记录', 'Preserve original path')}
              description={l('复制后仍记录来源路径，便于追溯。', 'Keep the source path after copying for traceability.')}
              checked={activeLibrarySettings.preserveOriginalPath}
              onChange={(checked) => updateLibrarySetting('preserveOriginalPath', checked)}
            />
            <ToggleRow
              embedded
              title={l('文库显示阅读热力', 'Show Reading Heat in Library')}
              description={l(
                '在“我的文库”条目右侧显示 PDF 阅读停留分布。',
                'Show PDF reading-time distribution on the right side of library rows.',
              )}
              checked={settings.showLibraryReadingHeatmap}
              onChange={(checked) => onSettingChange('showLibraryReadingHeatmap', checked)}
            />
          </SettingsGroup>

          <SettingsGroup
            title={l('元数据源（OpenAlex）', 'Metadata Source (OpenAlex)')}
            description={l(
              '导入和批量解析会优先查询 OpenAlex，再使用 Crossref 兜底。API Key 可选，加密保存于应用密钥区；mailto 有助于进入 OpenAlex polite pool。',
              'Import and batch parsing query OpenAlex first, with Crossref fallback. API key is optional and stored in encrypted app secrets; mailto helps OpenAlex place requests in the polite pool.',
            )}
          >
            <ToggleRow
              embedded
              title={l('启用 OpenAlex', 'Enable OpenAlex')}
              description={l(
                '关闭后将跳过 OpenAlex，只使用其他可用的元数据来源。',
                'When disabled, PaperQuay skips OpenAlex and uses other available metadata sources.',
              )}
              checked={activeLibrarySettings.openAlexEnabled}
              onChange={(checked) => updateLibrarySetting('openAlexEnabled', checked)}
            />
            <SettingsRow>
              <div className="grid gap-3 md:grid-cols-2">
                <label htmlFor="pq-pref-openalex-api-key" className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('OpenAlex API Key（可选）', 'OpenAlex API Key (optional)')}
                  </span>
                  <SettingsInput
                    id="pq-pref-openalex-api-key"
                    value={openAlexApiKey ?? ''}
                    onChange={(event) => onOpenAlexApiKeyChange?.(event.target.value)}
                    type="password"
                    autoComplete="off"
                    placeholder={l('Premium key，可留空', 'Premium key, can be empty')}
                  />
                </label>
                <label htmlFor="pq-pref-openalex-mailto" className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('OpenAlex mailto（推荐）', 'OpenAlex mailto (recommended)')}
                  </span>
                  <SettingsInput
                    id="pq-pref-openalex-mailto"
                    value={activeLibrarySettings.openAlexMailto}
                    onChange={(event) => updateLibrarySetting('openAlexMailto', event.target.value)}
                    placeholder="name@example.com"
                  />
                </label>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('Zotero 集成', 'Zotero Integration')}
            description={l(
              '连接本机 Zotero 数据库读取分类与附件，并在本地缺失 PDF 时通过 Web API 回退下载。',
              'Connect your local Zotero database for collections and attachments, with optional Web API fallback when local PDFs are missing.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-zotero-dir"
              label={l('Zotero 本地数据目录', 'Zotero Local Data Directory')}
              description={l(
                '用于读取 Zotero 附件与分类树，目录中应包含 zotero.sqlite。',
                'Used to read Zotero attachments and collection trees. The directory should contain zotero.sqlite.',
              )}
            >
              <SettingsInput
                id="pq-pref-zotero-dir"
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
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  {l('自动查找', 'Auto Detect')}
                </button>
                <button
                  type="button"
                  onClick={onSelectLocalZoteroDir}
                  disabled={libraryLoading}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  {l('选择目录', 'Select Directory')}
                </button>
                <button
                  type="button"
                  onClick={onReloadLocalZotero}
                  disabled={libraryLoading}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  {l('重新读取', 'Reload')}
                </button>
                <button
                  type="button"
                  onClick={onImportLocalZotero}
                  disabled={libraryLoading}
                  className="pq-button-primary px-3 py-1.5 text-xs"
                >
                  {l('读取并导入本地文库', 'Read and Import to Library')}
                </button>
              </div>
            </SettingsRow>

            <SettingsRow
              label={l('Zotero Web 回退', 'Zotero Web Fallback')}
              description={l(
                '当本地 PDF 缺失时，通过 Zotero Web API 回退获取附件。',
                'When the local PDF is missing, fetch the attachment through the Zotero Web API fallback.',
              )}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">API Key</span>
                  <SettingsInput
                    value={zoteroApiKey}
                    onChange={(event) => onZoteroApiKeyChange(event.target.value)}
                    type="password"
                    placeholder={l(
                      '仅在本地 PDF 缺失时填写 API Key',
                      'Only required when the local PDF is missing.',
                    )}
                  />
                </label>
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">User ID</span>
                  <SettingsInput
                    value={zoteroUserId}
                    onChange={(event) => onZoteroUserIdChange(event.target.value)}
                    placeholder={l(
                      '可留空，首次回退时自动获取',
                      'Optional. Auto-detected on first fallback.',
                    )}
                  />
                </label>
              </div>
            </SettingsRow>

            <SettingsRow
              htmlFor="pq-pref-remote-pdf-dir"
              label={l('远程 PDF 下载目录', 'Remote PDF Download Directory')}
              description={l(
                '当通过 Zotero Web 获取 PDF 时，保存到此目录。',
                'When downloading PDFs through Zotero Web, save them to this directory.',
              )}
            >
              <SettingsInput
                id="pq-pref-remote-pdf-dir"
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
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {l('选择目录', 'Select Directory')}
                </button>
                <button
                  type="button"
                  onClick={() => onSettingChange('remotePdfDownloadDir', '')}
                  className="pq-button px-3 py-1.5 text-xs"
                >
                  {l('清空路径', 'Clear Path')}
                </button>
              </div>
            </SettingsRow>
          </SettingsGroup>
        </>
      ) : null}

      {activeSection === 'reading' ? (
        <>
          <SettingsGroup
            title={l('排版与外观', 'Typography & Appearance')}
            description={l(
              '调整结构化阅读正文的字体、密度与 PDF 页面阴影。',
              'Tune structured reading typography, spacing density, and PDF page shadows.',
            )}
          >
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-reader-font"
              label={l('阅读正文字体', 'Reader Body Font')}
              description={l(
                '在结构化阅读视图中切换无衬线与学术衬线字体（公式与代码块保持独立字体）。',
                'Switch between sans-serif and academic serif typography in structured reading view (math and code keep their dedicated fonts).',
              )}
              controlClassName="sm:w-56"
            >
              <SettingsSelect
                id="pq-pref-reader-font"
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
            </SettingsRow>
            <ToggleRow
              embedded
              title={l('紧凑阅读模式', 'Compact Reading Mode')}
              description={l(
                '压缩结构块列表的间距，适合长文快速通读。',
                'Reduce block spacing for faster reading in long documents.',
              )}
              checked={settings.compactReading}
              onChange={(checked) => onSettingChange('compactReading', checked)}
            />
            <ToggleRow
              embedded
              title={l('柔和页面阴影', 'Soft Page Shadow')}
              description={l(
                '为 PDF 页面添加更轻的阴影层次。',
                'Render PDF pages with a softer shadow treatment.',
              )}
              checked={settings.softPageShadow}
              onChange={(checked) => onSettingChange('softPageShadow', checked)}
            />
          </SettingsGroup>

          <SettingsGroup
            title={l('阅读联动与追踪', 'Navigation & Tracking')}
            description={l(
              '控制 PDF 打开时的自动加载、双栏联动与停留时长统计。',
              'Control automatic structured-JSON loading, linked scrolling, and reading heat tracking.',
            )}
          >
            <ToggleRow
              embedded
              title={l('自动加载同名 JSON', 'Auto Load Sibling JSON')}
              description={l(
                '打开 PDF 时，自动尝试加载同目录下对应的 content_list_v2.json。',
                'When opening a PDF, automatically try to load the matching content_list_v2.json from the same directory.',
              )}
              checked={settings.autoLoadSiblingJson}
              onChange={(checked) => onSettingChange('autoLoadSiblingJson', checked)}
            />
            <ToggleRow
              embedded
              title={l('平滑滚动联动', 'Smooth Linked Scrolling')}
              description={l(
                '在 PDF 与结构块之间联动时，使用更平滑的滚动定位。',
                'Use smoother scrolling when navigating between the PDF and structured blocks.',
              )}
              checked={settings.smoothScroll}
              onChange={(checked) => onSettingChange('smoothScroll', checked)}
            />
            <ToggleRow
              embedded
              title={l('统计 PDF 阅读热力', 'Track PDF Reading Heat')}
              description={l(
                '记录 PDF 不同位置的停留时长，用于阅读热力进度和文库阅读概览。',
                'Record time spent at different PDF positions for the reading heat progress and library overview.',
              )}
              checked={settings.enablePdfReadingHeatmap}
              onChange={(checked) => onSettingChange('enablePdfReadingHeatmap', checked)}
            />
          </SettingsGroup>

          <SettingsGroup
            title={l('结构化块视图', 'Structured Block View')}
            description={l(
              '控制右侧结构化阅读区显示的元信息与页面装饰过滤。',
              'Control metadata display and decorative block filtering in the structured reading pane.',
            )}
          >
            <ToggleRow
              embedded
              title={l('显示块元信息', 'Show Block Metadata')}
              description={l(
                '在结构块中显示页码、类型等辅助信息。',
                'Show page numbers, block types, and related metadata in the block view.',
              )}
              checked={settings.showBlockMeta}
              onChange={(checked) => onSettingChange('showBlockMeta', checked)}
            />
            <ToggleRow
              embedded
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
          </SettingsGroup>
        </>
      ) : null}

      {activeSection === 'mineru' ? (
        <>
          <SettingsGroup
            title={l('接口凭证与服务地址', 'API Credentials & Endpoint')}
            description={l(
              '配置 MinerU API Token 与接口地址；支持多 Key 轮换调度和本地兼容部署。',
              'Configure MinerU API tokens and endpoint URL; supports multi-key rotation and self-hosted compatible deployments.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-mineru-token"
              label="MinerU API Token"
              description={
                <span>
                  {l(
                    '连接官方云端时支持同时录入多个 Key（每行一个或逗号分隔），解析时自动轮换并在额度耗尽时故障切换；自建本地/局域网 MinerU 服务可留空 Token。可前往 ',
                    'For MinerU Cloud, supports multiple keys (one per line or comma-separated) with round-robin rotation and failover. Leave empty for self-hosted local/LAN MinerU. Visit ',
                  )}
                  <button
                    type="button"
                    onClick={() => void desktopService.openExternalUrl('https://mineru.net/')}
                    className="font-semibold text-[var(--pq-info)] underline decoration-[color-mix(in_srgb,var(--pq-info)_55%,transparent)] underline-offset-2 transition hover:opacity-80"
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
                    id="pq-pref-mineru-token"
                    rows={showMineruTokens ? Math.min(Math.max(mineruTokens.length + 1, 3), 8) : 3}
                    value={mineruApiToken}
                    onChange={(event) => onMineruApiTokenChange(event.target.value)}
                    style={!showMineruTokens ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined}
                    placeholder={l(
                      '输入 MinerU API Token（支持多个 Key，一行一个）\n例如：\nkey_01xxxxxxxx\nkey_02xxxxxxxx',
                      'Enter MinerU API Token (supports multiple keys, one per line)\nExample:\nkey_01xxxxxxxx\nkey_02xxxxxxxx',
                    )}
                    className="pr-10 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setShowMineruTokens((prev) => !prev)}
                    className="pq-icon-button absolute right-2 top-2 h-7 w-7"
                    title={showMineruTokens ? l('隐藏 API Key', 'Hide API Keys') : l('显示 API Key', 'Show API Keys')}
                    aria-label={showMineruTokens ? l('隐藏 API Key', 'Hide API Keys') : l('显示 API Key', 'Show API Keys')}
                  >
                    {showMineruTokens ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span
                    className={clsx(
                      'inline-flex items-center gap-1.5 rounded-[var(--pq-radius-sm)] px-2 py-0.5 font-medium',
                      mineruTokens.length > 0 || !mineruNeedsToken
                        ? 'bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                        : 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]',
                    )}
                  >
                    <span
                      className={clsx(
                        'inline-block h-1.5 w-1.5 rounded-full',
                        mineruTokens.length > 0 || !mineruNeedsToken
                          ? 'bg-[var(--pq-success)]'
                          : 'bg-[var(--pq-warning)]',
                      )}
                    />
                    {!mineruNeedsToken
                      ? l(
                          '自建 MinerU 免 Token 模式（/file_parse）',
                          'Self-hosted MinerU (No Token Required, /file_parse)',
                        )
                      : mineruTokens.length > 0
                        ? l(
                            `已识别 ${mineruTokens.length} 个 Key（轮换使用）`,
                            `${mineruTokens.length} Key(s) active (Round-robin)`,
                          )
                        : l('尚未配置 Key', 'No Keys Configured')}
                  </span>
                  {mineruTokens.length > 1 ? (
                    <span className="text-[11px] text-[var(--pq-text-faint)]">
                      {l(
                        '解析时自动轮询分发，单 Key 额度耗尽时自动切换',
                        'Round-robin distribution with automatic failover on quota exhaustion',
                      )}
                    </span>
                  ) : null}
                </div>
              </div>
            </SettingsRow>

            <SettingsRow
              htmlFor="pq-pref-mineru-base-url"
              label={l('MinerU API Base URL', 'MinerU API Base URL')}
              description={l(
                '留空时使用官方地址 https://mineru.net/api/v4；本机或局域网自建 mineru-api 填写服务根地址（如 http://127.0.0.1:8000），PaperQuay 将直连 /file_parse 且无需 Token。',
                'Leave empty to use official https://mineru.net/api/v4. For a self-hosted local/LAN mineru-api, enter its base URL (e.g. http://127.0.0.1:8000) to upload via /file_parse without a token.',
              )}
            >
              <SettingsInput
                id="pq-pref-mineru-base-url"
                value={settings.mineruApiBaseUrl}
                onChange={(event) => onSettingChange('mineruApiBaseUrl', event.target.value)}
                placeholder="https://mineru.net/api/v4"
              />
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('默认解析参数与缓存', 'Default Parameters & Cache')}
            description={l(
              '设置全局默认解析策略及本地解析产物保存路径。',
              'Configure global default parse options and local output cache storage.',
            )}
          >
            <SettingsRow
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
            </SettingsRow>

            <SettingsRow
              htmlFor="pq-pref-mineru-cache-dir"
              label={l('MinerU 缓存目录', 'MinerU Cache Directory')}
              description={l(
                '用于保存 content_list_v2.json、middle.json、full.md 与 manifest 等解析产物。',
                'Stores content_list_v2.json, middle.json, full.md, manifest, and related parse outputs.',
              )}
            >
              <SettingsInput
                id="pq-pref-mineru-cache-dir"
                value={settings.mineruCacheDir}
                onChange={(event) => onSettingChange('mineruCacheDir', event.target.value)}
                placeholder={
                  resolvedDefaultMineruCacheDir
                    ? l(
                        `留空使用默认目录：${resolvedDefaultMineruCacheDir}`,
                        `Leave empty to use default: ${resolvedDefaultMineruCacheDir}`,
                      )
                    : l(
                        '留空使用默认 .mineru-cache 目录，或选择自定义目录',
                        'Leave empty to use default .mineru-cache, or choose a custom directory',
                      )
                }
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!effectiveMineruCacheAvailable || mineruCachePruneBusy}
                  onClick={() => void handlePruneMineruCache()}
                  title={
                    effectiveMineruCacheAvailable
                      ? l(
                          `先预览再确认；扫描目标目录：${effectiveMineruCacheDir}`,
                          `Preview first, then confirm. Target cache directory: ${effectiveMineruCacheDir}`,
                        )
                      : l(
                          '尚未检测到已存在的 MinerU 缓存目录。',
                          'No existing MinerU cache directory detected yet.',
                        )
                  }
                >
                  {mineruCachePruneBusy
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
                    : <ScanText className="h-3.5 w-3.5" strokeWidth={1.8} />}
                  {l('扫描并清理冗余缓存', 'Scan & Prune Redundant Cache')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void selectDirectoryAndRefresh(onSelectMineruCacheDir, 'mineruCacheDir')}
                >
                  <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {l('选择目录', 'Select Directory')}
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => onSettingChange('mineruCacheDir', '')}
                >
                  {l('清空路径', 'Clear Path')}
                </Button>
                {onRepairMineruCacheImages ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void onRepairMineruCacheImages()}
                    title={l(
                      '扫描全部缓存，把指向不存在文件的图片引用重新指向实际的 part_N_ 文件。幂等，可随时重复执行。',
                      'Scan every cache and repoint image references that point at missing files to the actual part_N_ files. Idempotent and safe to re-run.',
                    )}
                  >
                    <Wrench className="h-3.5 w-3.5" strokeWidth={1.8} />
                    {l('修复图片引用', 'Repair Image References')}
                  </Button>
                ) : null}
              </div>
              <PathAuthorizationWarning
                status={authorizationStatus?.mineruCacheDir}
                error={authorizationError?.field === 'mineruCacheDir' ? authorizationError.message : undefined}
                l={l}
                onSelect={() => void selectDirectoryAndRefresh(onSelectMineruCacheDir, 'mineruCacheDir')}
              />
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('自动解析与批量任务', 'Automation & Batch Jobs')}
            description={l(
              '控制 MinerU 自动解析触发条件、批量并发度与全库批处理任务。',
              'Control auto parsing, batch concurrency, and library-wide parsing jobs.',
            )}
          >
            <ToggleRow
              embedded
              title={l('自动执行 MinerU 解析', 'Auto Run MinerU Parse')}
              description={l(
                '检测到可处理 PDF 时自动触发 MinerU 解析。',
                'Automatically trigger MinerU parsing when a processable PDF is detected.',
              )}
              checked={settings.autoMineruParse}
              onChange={(checked) => onSettingChange('autoMineruParse', checked)}
            />

            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-mineru-concurrency"
              label={l('MinerU 批处理并发数', 'MinerU Batch Concurrency')}
              description={l(
                '控制批量 MinerU 解析的并发度（1–8），数值过高可能导致限流或性能波动。',
                'Controls batch MinerU parse concurrency (1–8). High values may trigger rate limits.',
              )}
              controlClassName="sm:w-32"
            >
              <SettingsInput
                id="pq-pref-mineru-concurrency"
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
            </SettingsRow>

            <SettingsRow>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onBatchMineruParse}
                  disabled={batchMineruRunning}
                  className="pq-button-primary px-3.5 py-2 text-xs"
                >
                  {batchMineruRunning
                    ? l('处理中...', 'Processing...')
                    : l('启动 MinerU 批量解析', 'Start MinerU Batch Parse')}
                </button>
                {batchMineruRunning ? (
                  <button
                    type="button"
                    onClick={onToggleBatchMineruPause}
                    className="pq-button px-3.5 py-2 text-xs"
                  >
                    {batchMineruPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                  </button>
                ) : null}
                {batchMineruRunning ? (
                  <button
                    type="button"
                    onClick={onCancelBatchMineru}
                    className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-danger)] transition hover:border-[var(--pq-danger)]"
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
            </SettingsRow>
          </SettingsGroup>

          <details className="rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)]">
            <summary className="cursor-pointer px-4 py-3 text-[13px] font-medium text-[var(--pq-text)]">
              {l('旧版兼容：RetainPDF 凭证覆盖', 'Legacy compatibility: RetainPDF credential overrides')}
            </summary>
            <SettingsGroup
              title={l('RetainPDF 凭证覆盖', 'RetainPDF credential overrides')}
              description={l(
                '仅旧版 RetainPDF 加密凭证无法复用时填写。凭证随 PaperQuay 密钥加密保存。',
                'Use only when encrypted credentials from an older RetainPDF version cannot be reused. Stored with PaperQuay encrypted secrets.',
              )}
            >
              {([
                ['retainPdfPaddleToken', 'PaddleOCR Token', ''],
                ['retainPdfMineruToken', 'MinerU Token', parseMineruTokens(mineruApiToken)[0] ?? ''],
                ['retainPdfTranslationApiKey', l('翻译 API Key', 'Translation API Key'), translationApiKey],
              ] as const).map(([key, label, existing]) => (
                <SettingsRow key={key} htmlFor={`pq-pref-${key}`} label={label}>
                  <div className="flex items-center gap-2">
                    <SettingsInput
                      id={`pq-pref-${key}`}
                      type="password"
                      autoComplete="off"
                      aria-label={label}
                      value={retainPdfCredentials?.[key] ?? ''}
                      onChange={(event) => onRetainPdfCredentialChange?.(key, event.target.value)}
                      placeholder={l('可选覆盖凭证', 'Optional credential override')}
                      className="min-w-0 flex-1"
                    />
                    {key !== 'retainPdfPaddleToken' ? (
                      <Button size="sm" variant="secondary" disabled={!existing} onClick={() => onRetainPdfCredentialChange?.(key, existing)}>
                        {l('复用现有', 'Reuse existing')}
                      </Button>
                    ) : null}
                    <Button size="sm" variant="secondary" onClick={() => onRetainPdfCredentialChange?.(key, '')}>
                      {l('清空', 'Clear')}
                    </Button>
                  </div>
                </SettingsRow>
              ))}
            </SettingsGroup>
          </details>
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

      <AuthorizedFoldersSection active={activeSection === 'storage'} l={l} />
      <StorageGovernanceSection
        active={activeSection === 'storage'}
        l={l}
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

      {activeSection === 'models' || activeSection === 'embedding' ? (
        <>
          <SettingsField
            label={l('本地 RAG Embedding 配置', 'Local RAG Embedding Configuration')}
          description={l(
            '本地 RAG 会只读取这里的 Base URL、API Key 和 Model，不再复用 AI 模型预设。',
            'Local RAG reads only the Base URL, API key, and model configured here instead of the shared AI model presets.',
          )}
        >
          <div className="grid gap-3 md:grid-cols-2">
            <label className="block space-y-1.5 md:col-span-2">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">Base URL</span>
              <SettingsInput
                value={settings.embeddingBaseUrl}
                onChange={(event) => onSettingChange('embeddingBaseUrl', event.target.value)}
                placeholder="https://api.openai.com"
              />
            </label>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">API Key</span>
              <SettingsInput
                value={embeddingApiKey}
                onChange={(event) => onEmbeddingApiKeyChange(event.target.value)}
                type="password"
                placeholder={l(
                  '输入 embedding 服务对应的 API Key',
                  'Enter the API key for the embedding service',
                )}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">Model</span>
              <SettingsInput
                value={settings.embeddingModel}
                onChange={(event) => onSettingChange('embeddingModel', event.target.value)}
                placeholder="text-embedding-3-small / Qwen/Qwen3-Embedding-8B"
              />
            </label>
          </div>

          <div className="grid gap-3 border-t border-[var(--pq-border-soft)] pt-3.5 md:grid-cols-3">
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                {l('向量维度（Dimensions）', 'Dimensions')}
              </span>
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
                placeholder={l('留空使用默认维度', 'Provider default')}
              />
              <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {l(
                  '仅服务支持 `dimensions` 时生效；变更会切换索引键。',
                  'Used when supported; changes create a new index key.',
                )}
              </span>
            </label>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                {l('请求超时（秒）', 'Request Timeout (s)')}
              </span>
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
              <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {l('范围 10–600 秒。', 'Range: 10–600 seconds.')}
              </span>
            </label>
            <label className="block space-y-1.5">
              <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                {l('索引批大小', 'Index Batch Size')}
              </span>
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
              <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                {l(
                  '每批发送的 chunk 数；过大易限流或超时。',
                  'Chunks per request; high values risk rate limits.',
                )}
              </span>
            </label>
          </div>

          <div className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-info)]">
            {l(
              '建议填写专门的 embeddings 模型，而不是普通 chat 模型。Base URL 可填写服务根地址、`/v1`，或完整 `.../v1/embeddings`；软件会自动规范化后交给后端执行。',
              'Use a dedicated embeddings model instead of a chat model. Base URL can be the provider root, `/v1`, or `.../v1/embeddings`; it is normalized automatically.',
            )}
          </div>

          {!embeddingConfigured ? (
            <div className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]">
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
              className="pq-button px-3 py-2 text-xs disabled:cursor-not-allowed"
            >
              {embeddingTestState.status === 'testing' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
              ) : null}
              {l('测试 Embedding 连接', 'Test Embedding Connection')}
            </button>
            {embeddingTestState.message ? (
              <div
                className={clsx(
                  'min-w-0 flex-1 rounded-[var(--pq-radius-sm)] border px-3 py-2 text-xs leading-5',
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

          {embeddingTestState.status === 'ok'
            && embeddingTestState.detectedDimensions !== null
            && embeddingTestState.detectedDimensions >= 2048 ? (
            <div
              role="status"
              data-testid="pq-embedding-dimension-recommendation"
              className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-info)]"
            >
              {l(
                `维度优化建议：检测到当前模型返回 ${embeddingTestState.detectedDimensions} 维向量。若服务支持 dimensions 参数，为新建索引手动填写 1024 或 2048 维可显著减少磁盘与内存占用；当前配置未被自动修改。`,
                `Dimension recommendation: detected ${embeddingTestState.detectedDimensions}-dimensional vectors. For new indexing, consider setting Dimensions above to 1024 or 2048 (if supported by your provider) to significantly reduce disk and memory usage. Your current setting has not been changed automatically.`,
              )}
            </div>
          ) : null}
          </SettingsField>

          <SettingsGroup
            title={l('检索重排（Reranker）', 'Retrieval Reranker')}
            description={l(
              '在混合检索与 RRF 融合后对候选片段二次精排，显著提升长文档与复杂学术问句的 Top-K 命中精度；任何超时或接口异常都会无缝回退 RRF。',
              'Rerank RRF-fused candidates to improve Top-K precision on long documents and complex queries. Timeouts or API errors fall back seamlessly to RRF.',
            )}
          >
            <ToggleRow
              embedded
              title={l('启用检索重排', 'Enable Retrieval Reranking')}
              description={l(
                '开启后，本地 RAG 会在 RRF 候选池上执行二次重排；关闭时保持极速 RRF 排序，不产生额外请求。',
                'When enabled, local RAG reranks the RRF candidate pool; when off, fast RRF ordering is used without extra requests.',
              )}
              checked={rerankEnabled}
              onChange={(checked) => onSettingChange('rerankEnabled', checked)}
            />

            <SettingsRow
              htmlFor="pq-pref-rerank-provider"
              label={l('重排服务商', 'Reranker Provider')}
              description={l(rerankProviderPreset.descriptionZh, rerankProviderPreset.descriptionEn)}
            >
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <SettingsSelect
                    id="pq-pref-rerank-provider"
                    value={rerankProvider}
                    onChange={(event) => {
                      const nextProvider = normalizeRerankProvider(event.target.value);
                      onSettingChange('rerankProvider', nextProvider);
                      setRerankTestState({ status: 'idle', message: '' });
                    }}
                  >
                    {rerankProviderOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </SettingsSelect>
                </div>
                {rerankProviderPreset.defaultBaseUrl || rerankProviderPreset.defaultModel ? (
                  <Button
                    size="md"
                    variant="secondary"
                    onClick={() => {
                      if (rerankProviderPreset.defaultBaseUrl) {
                        onSettingChange('rerankBaseUrl', rerankProviderPreset.defaultBaseUrl);
                      }
                      if (rerankProviderPreset.defaultModel) {
                        onSettingChange('rerankModel', rerankProviderPreset.defaultModel);
                      }
                      setRerankTestState({ status: 'idle', message: '' });
                    }}
                  >
                    {l('填入推荐默认', 'Fill Provider Defaults')}
                  </Button>
                ) : null}
              </div>
            </SettingsRow>

            <SettingsRow>
              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-1.5 md:col-span-2">
                  <label
                    htmlFor="pq-pref-rerank-base-url"
                    className="block text-xs font-medium text-[var(--pq-text-muted)]"
                  >
                    {l('重排接口地址（Base URL）', 'Rerank Base URL')}
                  </label>
                  <SettingsInput
                    id="pq-pref-rerank-base-url"
                    value={rerankBaseUrl}
                    onChange={(event) => {
                      onSettingChange('rerankBaseUrl', event.target.value);
                      setRerankTestState({ status: 'idle', message: '' });
                    }}
                    placeholder={rerankProviderPreset.baseUrlPlaceholder}
                  />
                  <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                    {rerankProvider === 'custom'
                      ? l(
                          '填写兼容 OpenAI / Cohere /rerank 协议的完整接口地址。',
                          'Enter the full OpenAI / Cohere /rerank-compatible endpoint URL.',
                        )
                      : l(
                          `留空将使用默认地址：${rerankProviderPreset.defaultBaseUrl}`,
                          `Leave empty to use default: ${rerankProviderPreset.defaultBaseUrl}`,
                        )}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="pq-pref-rerank-model"
                    className="block text-xs font-medium text-[var(--pq-text-muted)]"
                  >
                    {l('重排模型（Model）', 'Rerank Model')}
                  </label>
                  <SettingsInput
                    id="pq-pref-rerank-model"
                    value={rerankModel}
                    onChange={(event) => {
                      onSettingChange('rerankModel', event.target.value);
                      setRerankTestState({ status: 'idle', message: '' });
                    }}
                    placeholder={rerankProviderPreset.modelPlaceholder}
                  />
                  <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                    {rerankProvider === 'custom'
                      ? l('填写服务端已加载的重排模型名称。', 'Enter the rerank model name served by your endpoint.')
                      : l(
                          `留空默认使用 ${rerankProviderPreset.defaultModel}`,
                          `Leave empty to use ${rerankProviderPreset.defaultModel}`,
                        )}
                  </span>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="pq-pref-rerank-top-n"
                    className="block text-xs font-medium text-[var(--pq-text-muted)]"
                  >
                    {l('重排保留条数（Top-N）', 'Rerank Top-N')}
                  </label>
                  <SettingsInput
                    id="pq-pref-rerank-top-n"
                    type="number"
                    min={1}
                    max={30}
                    step={1}
                    value={String(rerankTopN)}
                    onChange={(event) =>
                      onSettingChange('rerankTopN', normalizeRerankTopN(event.target.value))
                    }
                  />
                  <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                    {l('范围 1–30，默认 8。', 'Range 1–30, default 8.')}
                  </span>
                </div>

                <div className="space-y-1.5 md:col-span-2">
                  <label
                    htmlFor="pq-pref-rerank-api-key"
                    className="block text-xs font-medium text-[var(--pq-text-muted)]"
                  >
                    {l('重排 API Key', 'Rerank API Key')}
                  </label>
                  <div className="relative">
                    <SettingsInput
                      id="pq-pref-rerank-api-key"
                      type={showRerankApiKey ? 'text' : 'password'}
                      autoComplete="off"
                      value={rerankApiKey}
                      onChange={(event) => {
                        onRerankApiKeyChange?.(event.target.value);
                        setRerankTestState({ status: 'idle', message: '' });
                      }}
                      placeholder={
                        rerankProvider === 'custom'
                          ? l('若本地兼容服务免鉴权可留空', 'Optional for unauthenticated local services')
                          : l('输入重排服务 API Key', 'Enter the reranker service API key')
                      }
                      className="pr-10"
                    />
                    <IconButton
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowRerankApiKey((prev) => !prev)}
                      className="absolute right-1.5 top-1/2 -translate-y-1/2"
                      title={
                        showRerankApiKey
                          ? l('隐藏重排 API Key', 'Hide Rerank API Key')
                          : l('显示重排 API Key', 'Show Rerank API Key')
                      }
                      aria-label={
                        showRerankApiKey
                          ? l('隐藏重排 API Key', 'Hide Rerank API Key')
                          : l('显示重排 API Key', 'Show Rerank API Key')
                      }
                      aria-pressed={showRerankApiKey}
                    >
                      {showRerankApiKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </IconButton>
                  </div>
                  <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                    {l(
                      'API Key 仅通过系统密钥区加密保存，不会写入明文设置文件。',
                      'API key is stored only in encrypted app secrets and never written to plaintext settings.',
                    )}
                  </span>
                </div>
              </div>

              {rerankEnabled && !rerankApiConfigured && !rerankLlmFallbackEnabled ? (
                <div className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]">
                  {l(
                    '已开启检索重排但尚未填完重排 API 配置，也未开启下方 LLM 降级开关；检索将继续自动使用 RRF 排序。',
                    'Retrieval reranking is enabled, but neither the Rerank API nor the LLM fallback below is configured; retrieval will continue using RRF ordering.',
                  )}
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-3 pt-1">
                <Button
                  size="md"
                  variant="secondary"
                  onClick={() => void handleTestRerankConnection()}
                  disabled={!rerankApiConfigured || rerankTestState.status === 'testing'}
                >
                  {rerankTestState.status === 'testing' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.8} />
                  ) : null}
                  {l('测试连通', 'Test Connection')}
                </Button>
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="pq-rerank-test-status"
                  className={clsx(
                    'min-w-0 flex-1 text-xs leading-5',
                    rerankTestState.message
                      ? clsx(
                          'rounded-[var(--pq-radius-sm)] border px-3 py-2',
                          rerankTestState.status === 'ok'
                            ? 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                            : rerankTestState.status === 'fail'
                              ? 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]'
                              : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]',
                        )
                      : 'sr-only',
                  )}
                >
                  {rerankTestState.message}
                </div>
              </div>
            </SettingsRow>

            <ToggleRow
              embedded
              title={l(
                '未配置重排 API 时启用 LLM 列表重排降级',
                'Enable LLM Listwise Rerank Fallback when Rerank API is not configured',
              )}
              description={l(
                '仅向当前问答模型发送候选编号、章节路径与前 220 字摘要进行列表排序；若请求超时、返回格式异常或发生错误，将无缝回退到 RRF 原始排序。',
                'Sends only candidate IDs, section paths, and first 220-character previews to the active chat model for listwise ranking. Timeouts, malformed responses, or errors fall back seamlessly to RRF.',
              )}
              checked={rerankLlmFallbackEnabled}
              onChange={(checked) => onSettingChange('rerankLlmFallbackEnabled', checked)}
            />
          </SettingsGroup>
        </>
      ) : null}

      {activeSection === 'translation' ? (
        <>
          <SettingsGroup
            title={l('翻译引擎', 'Translation Engine')}
            description={l(
              '可分别为全文/标题翻译与划词翻译选择 AI 大模型（OpenAI 兼容，含 Qwen-MT）或免 API Key 的微软免费翻译。',
              'Choose between AI LLM (OpenAI-compatible, including Qwen-MT) and built-in free Microsoft Translate (no API key) for document/title and selection translation.',
            )}
          >
            <SettingsRow
              label={l('全文与标题翻译引擎', 'Document & Title Translation Engine')}
              description={l(
                '微软免费翻译内置 LaTeX 公式与行内代码保护，无需配置 API Key；AI 大模型支持自定义术语表与领域风格规则。',
                'Microsoft Free Translate protects LaTeX math & inline code with no API key required; AI LLM supports custom glossary and style rules.',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('全文与标题翻译引擎', 'Document & Title Translation Engine')}
                columns={2}
                value={settings.translationProvider}
                onChange={(value) => onSettingChange('translationProvider', value)}
                options={[
                  {
                    value: 'openai' as const,
                    label: l('AI 大模型（OpenAI 兼容）', 'AI LLM (OpenAI-Compatible)'),
                    description: l(
                      '使用模型配置中的翻译预设，支持术语表、风格规则与 Qwen-MT。',
                      'Uses your configured translation model preset with glossary, style rules, and Qwen-MT support.',
                    ),
                  },
                  {
                    value: 'microsoft-free' as const,
                    label: l('微软免费翻译（免 API Key）', 'Microsoft Free Translate (No API Key)'),
                    description: l(
                      '调用微软 Edge 批量翻译接口，自动保护 LaTeX 公式与代码，开箱即用。',
                      'Uses Microsoft Edge batch translation with automatic LaTeX formula & code protection.',
                    ),
                  },
                ]}
              />
            </SettingsRow>

            <SettingsRow
              label={l('划词翻译引擎', 'Selection Translation Engine')}
              description={l(
                '可独立切换划词翻译引擎，例如全文用大模型精翻、划词用微软免费翻译实现极速低成本查阅。',
                'Optionally pick a different engine for instant selection translation (e.g. Microsoft Free for fast lookup).',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('划词翻译引擎', 'Selection Translation Engine')}
                columns={2}
                value={settings.selectionTranslationProvider}
                onChange={(value) => onSettingChange('selectionTranslationProvider', value)}
                options={[
                  {
                    value: 'openai' as const,
                    label: l('AI 大模型（OpenAI 兼容）', 'AI LLM (OpenAI-Compatible)'),
                    description: l(
                      '使用模型配置中的划词翻译预设。',
                      'Uses your configured selection-translation model preset.',
                    ),
                  },
                  {
                    value: 'microsoft-free' as const,
                    label: l('微软免费翻译（免 API Key）', 'Microsoft Free Translate (No API Key)'),
                    description: l(
                      '免配置秒级划词翻译，不消耗大模型额度。',
                      'Zero-config fast selection translation without using LLM quota.',
                    ),
                  },
                ]}
              />
            </SettingsRow>

            <SettingsRow
              label={l('微软免费翻译连通性测试', 'Microsoft Free Translate Connectivity Test')}
              description={l(
                '验证当前网络环境是否可以正常访问微软 Edge 免费翻译服务。',
                'Verify that your current network can reach the Microsoft Edge translation endpoint.',
              )}
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => void handleTestMicrosoftTranslate()}
                  disabled={msTranslateTestState.status === 'testing'}
                  className="pq-button px-3.5 py-2 text-xs"
                >
                  {msTranslateTestState.status === 'testing' ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={1.9} />
                  ) : null}
                  {l('测试微软免费翻译', 'Test Microsoft Translate')}
                </button>
                {msTranslateTestState.message ? (
                  <div
                    className={clsx(
                      'min-w-0 flex-1 rounded-[var(--pq-radius-sm)] border px-3 py-2 text-xs leading-5',
                      msTranslateTestState.status === 'ok'
                        ? 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]'
                        : msTranslateTestState.status === 'fail'
                          ? 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]'
                          : 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]',
                    )}
                  >
                    {msTranslateTestState.message}
                  </div>
                ) : null}
              </div>
            </SettingsRow>
            <SettingsRow
              label={l('翻译缓存', 'Translation cache')}
              description={l(
                '当前文档会话中已缓存的翻译块数量。',
                'Number of translated blocks cached in the current document session.',
              )}
            >
              <div
                className="flex items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs text-[var(--pq-text-muted)]"
                data-testid="translation-cache-count"
              >
                <span>{l('已缓存', 'Cached')}</span>
                <span className="font-mono font-medium text-[var(--pq-text)]">
                  {l(`${translatedCount ?? 0} 块`, `${translatedCount ?? 0} blocks`)}
                </span>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('语言方向与交互行为', 'Languages & Interaction')}
            description={l(
              '配置源/目标语言、划词翻译体验与当前文档的整篇翻译操作。',
              'Configure language direction, selection translation behavior, and document-level actions.',
            )}
          >
            <SettingsRow>
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('源语言', 'Source Language')}
                  </span>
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
                </label>
                <label className="block space-y-1.5">
                  <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                    {l('目标语言', 'Target Language')}
                  </span>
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
                </label>
              </div>
              <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
                {l(
                  '整篇翻译会按结构块分批调用模型，并将结果缓存到当前文档会话中。',
                  'Full-document translation is executed in batches by structured blocks and cached in the current document session.',
                )}
              </div>
            </SettingsRow>

            <ToggleRow
              embedded
              title={l('启用划词翻译浮层', 'Enable Selection Translation Popover')}
              description={l(
                '在 PDF 或结构化正文中选中文本后，显示划词翻译浮层和相关操作。',
                'Show the selection translation popover and related actions after selecting text in the PDF or structured text.',
              )}
              checked={settings.enableSelectionTranslation}
              onChange={(checked) => onSettingChange('enableSelectionTranslation', checked)}
            />
            <ToggleRow
              embedded
              title={l('点击 PDF 段落显示译文', 'Show Translation When Clicking PDF Paragraphs')}
              description={l(
                '在 PDF 阅读模式点击 MinerU 解析出的段落时，弹出该段缓存译文或单段翻译入口。',
                'In PDF reading mode, show cached paragraph translation or a one-paragraph translation action when clicking MinerU parsed paragraphs.',
              )}
              checked={settings.enablePdfParagraphTranslationPopover}
              onChange={(checked) => onSettingChange('enablePdfParagraphTranslationPopover', checked)}
            />
            <ToggleRow
              embedded
              title={l('自动翻译划词', 'Auto Translate Selection')}
              description={l(
                '划词翻译浮层开启时，选中文本后自动请求翻译，无需手动点击翻译按钮。',
                'When the selection translation popover is enabled, automatically translate selected text without requiring a manual click.',
              )}
              checked={settings.autoTranslateSelection}
              onChange={(checked) => onSettingChange('autoTranslateSelection', checked)}
            />
            <ToggleRow
              embedded
              title={l('划词翻译后高亮原文', 'Highlight Source After Selection Translation')}
              description={l(
                '划词翻译完成后，在 PDF 或结构化正文中临时高亮刚刚翻译的原文位置。',
                'After selected-text translation completes, temporarily highlight the translated source text in the PDF or structured document.',
              )}
              checked={settings.highlightSelectionTranslation}
              onChange={(checked) => onSettingChange('highlightSelectionTranslation', checked)}
            />

            <SettingsRow>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => (translating ? onCancelTranslate?.() : onTranslate?.())}
                  disabled={translating ? !canCancelTranslate : !canTriggerTranslate}
                  className={clsx(
                    translating
                      ? 'inline-flex items-center justify-center gap-1.5 rounded-[var(--pq-radius-sm)] bg-[var(--pq-danger-button-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-danger-button-text)] transition hover:bg-[var(--pq-danger-button-bg-hover)] disabled:opacity-55'
                      : 'pq-button-primary px-3.5 py-2 text-xs',
                  )}
                >
                  <Languages className="h-3.5 w-3.5" strokeWidth={1.8} />
                  {translating
                    ? l('取消翻译', 'Cancel Translation')
                    : l('开始整篇翻译', 'Translate Document')}
                </button>
                <button
                  type="button"
                  onClick={() => onClearTranslations?.()}
                  disabled={!canClearTranslations}
                  className="pq-button px-3.5 py-2 text-xs"
                >
                  {l('清空翻译缓存', 'Clear Translation Cache')}
                </button>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsField
            label={l('翻译吞吐配置', 'Translation Throughput')}
            description={l(
              '控制整篇翻译时每批块数、并发数与请求频率上限。',
              'Control batch size, concurrency, and rate limits for full-document translation.',
            )}
          >
            <div className="grid gap-3 md:grid-cols-3">
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('每批块数', 'Blocks Per Batch')}
                </span>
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
              </label>
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('并发数', 'Concurrency')}
                </span>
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
              </label>
              <label className="block space-y-1.5">
                <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                  {l('每分钟请求数', 'Requests Per Minute')}
                </span>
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
                <span className="block text-[11px] leading-5 text-[var(--pq-text-faint)]">
                  {l('填 0 表示不限制，由软件直接发送请求。', 'Use 0 for unlimited requests.')}
                </span>
              </label>
            </div>
          </SettingsField>
          <SettingsGroup
            title={l('翻译术语表与领域风格规则', 'Translation Glossary & Domain Style Rules')}
            description={l(
              '在核心学术翻译规范之后追加术语映射与风格偏好（单段、整篇批量与标题翻译统一生效）。',
              'Appended after core academic translation rules for single-segment, batch, and title translation.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-translation-glossary"
              label={l('术语表（每行一条：原词 => 译词）', 'Terminology Glossary (one per line: Source => Target)')}
            >
              <SettingsTextarea
                id="pq-pref-translation-glossary"
                rows={4}
                value={settings.translationGlossary}
                onChange={(event) => onSettingChange('translationGlossary', event.target.value)}
                placeholder={l(
                  '例如：\nTransformer => Transformer\nAttention => 注意力机制\nAblation study => 消融实验',
                  'e.g.\nTransformer => Transformer\nAttention => 注意力机制\nAblation study => 消融实验',
                )}
              />
            </SettingsRow>
            <SettingsRow
              htmlFor="pq-pref-translation-style"
              label={l('领域风格规则', 'Domain Style Rules')}
            >
              <SettingsTextarea
                id="pq-pref-translation-style"
                rows={3}
                value={settings.translationStyleRules}
                onChange={(event) => onSettingChange('translationStyleRules', event.target.value)}
                placeholder={l(
                  '例如：流体力学与声学领域偏好；首次出现英文缩写保留括号原词；句式简明克制。',
                  'e.g. Prefer formal aeroacoustics terminology; keep English acronyms in parentheses on first mention.',
                )}
              />
            </SettingsRow>
          </SettingsGroup>
        </>
      ) : null}

      {activeSection === 'summaryQa' ? (
        <>
          <SettingsGroup
            title={l('论文概览', 'Paper Overview')}
            description={l(
              '配置论文概览的输入来源、输出语言及自动/批量生成策略。',
              'Configure overview input source, output language, and auto or batch generation.',
            )}
          >
            <SettingsRow
              label={l('概览输入来源', 'Overview Input Source')}
              description={l(
                '决定概览生成优先读取 PDF 文本还是 MinerU Markdown。',
                'Decide whether overview generation should prefer PDF text or MinerU Markdown.',
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs">
                <span className="text-[var(--pq-text-muted)]">{l('当前概览模型', 'Current Overview Preset')}</span>
                <span className="min-w-0 truncate font-medium text-[var(--pq-text)]">
                  {activeSummaryPreset?.label || activeSummaryPreset?.model || l('未选择', 'Unselected')}
                  {activeSummaryPreset?.baseUrl ? (
                    <span className="ml-1.5 font-normal text-[var(--pq-text-faint)]">
                      · {activeSummaryPreset.baseUrl}
                    </span>
                  ) : null}
                </span>
              </div>

              <SettingsOptionGroup
                ariaLabel={l('概览输入模式', 'Overview Source Mode')}
                value={settings.summarySourceMode}
                options={summarySourceOptions}
                onChange={(value) => onSettingChange('summarySourceMode', value)}
              />
            </SettingsRow>

            <SettingsRow
              label={l('概览输出语言', 'Overview Output Language')}
              description={l(
                '切换后会使用新的缓存 key，不会混用旧语言结果。',
                'Changing output language uses a separate cache key.',
              )}
            >
              <div className="grid gap-3 md:grid-cols-2">
                <SettingsSelect
                  aria-label={l('概览输出语言预设', 'Overview output language preset')}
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
                  aria-label={l('自定义概览输出语言', 'Custom overview output language')}
                  value={
                    settings.summaryOutputLanguage === 'follow-ui'
                      ? ''
                      : settings.summaryOutputLanguage
                  }
                  placeholder={l(
                    `例如：Chinese / English；留空则${resolvedSummaryLanguage}`,
                    `e.g. Chinese / English; leave empty for ${resolvedSummaryLanguage}`,
                  )}
                  onChange={(event) =>
                    onSettingChange(
                      'summaryOutputLanguage',
                      event.target.value.trimStart() || 'follow-ui',
                    )
                  }
                />
              </div>
              <div className="text-[11px] text-[var(--pq-text-faint)]">
                {l(
                  `当前实际输出语言：${resolvedSummaryLanguage}`,
                  `Effective output language: ${resolvedSummaryLanguage}`,
                )}
              </div>
            </SettingsRow>

            <ToggleRow
              embedded
              title={l('自动生成概览', 'Auto Generate Overview')}
              description={l(
                '检测到结构化内容后自动生成概览预览。',
                'Automatically generate an overview preview once structured content is available.',
              )}
              checked={settings.autoGenerateSummary}
              onChange={(checked) => onSettingChange('autoGenerateSummary', checked)}
            />

            <SettingsRow
              label={l('批量概览生成', 'Batch Overview Generation')}
              description={l(
                '为文库中已解析的论文批量生成概览。',
                'Generate overviews in batch for parsed papers in the library.',
              )}
            >
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={onBatchGenerateSummaries}
                  disabled={batchSummaryRunning}
                  className="pq-button px-3.5 py-2 text-xs"
                >
                  {batchSummaryRunning
                    ? l('处理中...', 'Processing...')
                    : l('全部生成概览', 'Generate All Overviews')}
                </button>
                {batchSummaryRunning ? (
                  <button
                    type="button"
                    onClick={onToggleBatchSummaryPause}
                    className="pq-button px-3.5 py-2 text-xs"
                  >
                    {batchSummaryPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                  </button>
                ) : null}
                {batchSummaryRunning ? (
                  <button
                    type="button"
                    onClick={onCancelBatchSummary}
                    className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-danger)] transition hover:border-[var(--pq-danger)]"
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
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup
            title={l('问答与本地 RAG 检索', 'QA & Local RAG Retrieval')}
            description={l(
              '控制问答上下文优先级、本地向量检索策略及知识库索引维护。Embedding 与检索重排接口请在“AI 模型”分区配置。',
              'Control QA context priority, local vector retrieval, and knowledge-base indexing. Configure the embedding and reranker endpoints under AI Models.',
            )}
          >
            <SettingsRow
              label={l('问答上下文来源', 'QA Context Source')}
              description={l(
                '控制问答时优先使用 MinerU Markdown 还是 PDF 文本。',
                'Choose whether QA should prefer MinerU Markdown or extracted PDF text.',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('问答上下文来源', 'QA Context Source')}
                value={settings.qaSourceMode}
                options={qaSourceOptions}
                onChange={(value) => onSettingChange('qaSourceMode', value)}
              />
            </SettingsRow>

            <ToggleRow
              embedded
              title={l('启用本地 RAG', 'Enable Local RAG')}
              description={l(
                '先检索相关片段，再回退到整篇上下文，可减少长文档问答失败和重复消耗。',
                'Retrieve relevant chunks first before falling back to full-document context.',
              )}
              checked={settings.localRagEnabled}
              onChange={(checked) => onSettingChange('localRagEnabled', checked)}
            />

            <ToggleRow
              embedded
              title={l('多轮追问自动改写检索词', 'Rewrite Follow-up Retrieval Queries')}
              description={l(
                '默认开启。仅在多轮追问较短或含指代词时，结合最近 2 轮问答轻量改写检索词（4 秒超时自动回退原问句）。',
                'Enabled by default. Rewrites short or coreferential follow-up questions using the last 2 turns before retrieval (4s timeout falls back silently).',
              )}
              checked={settings.qaQueryRewriteEnabled}
              onChange={(checked) => onSettingChange('qaQueryRewriteEnabled', checked)}
            />

            <SettingsRow
              label={l('默认问答检索模式', 'Default QA Retrieval Mode')}
              description={l(
                '单轮使用一次 RAG 检索；多轮允许模型调用只读学术检索工具继续查证。',
                'Single runs one RAG retrieval; Adaptive lets the model use read-only academic retrieval tools.',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('默认问答检索模式', 'Default QA Retrieval Mode')}
                value={settings.qaRetrievalMode}
                options={[
                  { value: 'single', label: l('单轮', 'Single') },
                  { value: 'adaptive', label: l('多轮', 'Adaptive') },
                ]}
                onChange={(value) => onSettingChange('qaRetrievalMode', value as ReaderSettings['qaRetrievalMode'])}
              />
            </SettingsRow>

            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-qa-max-rounds"
              label={l('多轮最大轮数', 'Adaptive Max Rounds')}
              description={l('范围 2–6，默认 4。', 'Range 2–6; default 4.')}
              controlClassName="sm:w-40"
            >
              <div className="flex items-center gap-2.5">
                <input
                  id="pq-pref-qa-max-rounds"
                  type="range"
                  min={2}
                  max={6}
                  step={1}
                  value={settings.qaMaxRounds}
                  onChange={(event) => onSettingChange('qaMaxRounds', Number(event.target.value))}
                  className="min-w-0 flex-1 accent-[var(--pq-accent)]"
                />
                <span className="w-6 shrink-0 text-right text-sm font-medium tabular-nums text-[var(--pq-text)]">{settings.qaMaxRounds}</span>
              </div>
            </SettingsRow>

            <SettingsRow
              label={l('检索来源模式', 'Retrieval Source Mode')}
              description={l(
                '决定本地 RAG 建立与检索向量片段时优先使用的文档内容源；推荐使用智能优先以避免双份存储膨胀。',
                'Choose which document text source local RAG prefers when indexing and retrieving chunks; Smart Single Source is recommended to avoid duplicate index bloat.',
              )}
            >
              <SettingsOptionGroup
                ariaLabel={l('检索来源模式', 'Retrieval Source Mode')}
                value={settings.ragSourceMode}
                options={ragSourceOptions}
                onChange={(value) => onSettingChange('ragSourceMode', value)}
              />
            </SettingsRow>

            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-rag-topk"
              label={l('Top-K 检索块数', 'Top-K Retrieved Blocks')}
              description={l(
                '每次 RAG 选取的最相近上下文块数量（1–12，建议 4–8）。',
                'Closest context blocks sent per query (1–12; recommended 4–8).',
              )}
              controlClassName="sm:w-32"
            >
              <SettingsInput
                id="pq-pref-rag-topk"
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
            </SettingsRow>

            {settings.localRagEnabled ? (
              <SettingsRow
                label={l('知识库索引管理', 'Knowledge Base Indexing')}
                description={
                  ragIndexOverview
                    ? l(
                        `已索引 ${ragIndexOverview.ready} · 待更新 ${ragIndexOverview.stale} · 待索引 ${ragIndexOverview.pending + ragIndexOverview.unindexed} · 失败 ${ragIndexOverview.failed} · 已排除 ${ragIndexOverview.excluded}`,
                        `Indexed ${ragIndexOverview.ready} · Update pending ${ragIndexOverview.stale} · Pending ${ragIndexOverview.pending + ragIndexOverview.unindexed} · Failed ${ragIndexOverview.failed} · Excluded ${ragIndexOverview.excluded}`,
                      )
                    : l(
                        '管理全库文献的自动索引、失败重试与索引存储整理。',
                        'Manage automatic indexing, failure retries, and vector storage compaction.',
                      )
                }
              >
                <div className="space-y-2.5">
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
                    <div className="grid gap-3 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3 sm:grid-cols-2">
                      <label className="block space-y-1.5">
                        <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                          {l('最多重试次数', 'Max attempts')}
                        </span>
                        <SettingsSelect
                          value={String(settings.ragAutoRetryMaxAttempts)}
                          onChange={(event) => onSettingChange('ragAutoRetryMaxAttempts', Number(event.target.value))}
                        >
                          {[1, 2, 3, 4, 5].map((value) => <option key={value} value={value}>{value}</option>)}
                        </SettingsSelect>
                      </label>
                      <label className="block space-y-1.5">
                        <span className="block text-xs font-medium text-[var(--pq-text-muted)]">
                          {l('重试间隔', 'Retry interval')}
                        </span>
                        <SettingsSelect
                          value={String(settings.ragAutoRetryIntervalMinutes)}
                          onChange={(event) => onSettingChange('ragAutoRetryIntervalMinutes', Number(event.target.value))}
                        >
                          {[5, 15, 30, 60, 120, 240].map((value) => (
                            <option key={value} value={value}>{l(`${value} 分钟`, `${value} min`)}</option>
                          ))}
                        </SettingsSelect>
                      </label>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={() => onBatchRagIndex?.({ mode: 'missing' })}
                      disabled={!ragIndexAvailable || ragIndexRunning}
                      className="pq-button-primary px-3.5 py-2 text-xs"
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
                        className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-warning)] transition hover:border-[var(--pq-warning)] disabled:opacity-55"
                      >
                        {l('更新过期索引', 'Update Outdated Indexes')}
                      </button>
                    ) : null}
                    {onCheckParseUpdatedRagIndexes && !ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={onCheckParseUpdatedRagIndexes}
                        disabled={
                          !ragIndexAvailable
                          || ragCheckingParseUpdated
                          || (ragIndexOverview ? (ragIndexOverview.ready + ragIndexOverview.stale) === 0 : false)
                        }
                        className="pq-button px-3.5 py-2 text-xs"
                        title={l(
                          '仅在本地比对已就绪文献的 PDF.js 修复、清洗结果与手工编辑，确认后再仅对受影响文献调用 Embedding 刷新。',
                          'Compare ready papers locally against PDF.js repairs, cleaned text, and manual edits before confirming any embedding refresh.',
                        )}
                      >
                        {ragCheckingParseUpdated
                          ? l('检查中...', 'Checking...')
                          : l('检查受解析更新影响的索引', 'Check Parse-Updated Indexes')}
                      </button>
                    ) : null}
                    {ragIndexOverview && ragIndexOverview.failed > 0 && !ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={() => onBatchRagIndex?.({ mode: 'failed' })}
                        disabled={!ragIndexAvailable}
                        className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-warning)] transition hover:border-[var(--pq-warning)] disabled:opacity-55"
                      >
                        {l('仅重建失败索引', 'Retry Failed Indexes')}
                      </button>
                    ) : null}
                    {ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={onToggleRagIndexPause}
                        className="pq-button px-3.5 py-2 text-xs"
                      >
                        {ragIndexPaused ? l('继续', 'Resume') : l('暂停', 'Pause')}
                      </button>
                    ) : null}
                    {ragIndexRunning ? (
                      <button
                        type="button"
                        onClick={onCancelRagIndex}
                        className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-danger)] transition hover:border-[var(--pq-danger)]"
                      >
                        {l('取消', 'Cancel')}
                      </button>
                    ) : null}
                  </div>
                  {ragStorageStats ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pq-border-soft)] pt-2.5">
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
                        className="pq-button px-3 py-1.5 text-xs"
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
              </SettingsRow>
            ) : null}
          </SettingsGroup>

          <SettingsGroup
            title={l('Prompt 补充指令与笔记提炼', 'Prompt Instructions & Note Distillation')}
            description={l(
              '补充指令追加在受保护的核心科研证据与输出契约之后，不会破坏引用标记或 JSON 结构。',
              'Additional instructions are appended after the protected evidence and formatting contract without breaking citations or JSON schemas.',
            )}
          >
            <SettingsRow
              htmlFor="pq-pref-qa-instructions"
              label={l('问答（QA）补充指令', 'QA Additional Instructions')}
            >
              <SettingsTextarea
                id="pq-pref-qa-instructions"
                rows={3}
                value={settings.qaAdditionalInstructions}
                onChange={(event) => onSettingChange('qaAdditionalInstructions', event.target.value)}
                placeholder={l(
                  '例如：优先用要点和表格对比核心数值；涉及实验结论时同时注明数据集与指标口径。',
                  'e.g. Prefer concise bullets and tables for numeric comparisons; state dataset and metric definitions.',
                )}
              />
            </SettingsRow>
            <SettingsRow
              htmlFor="pq-pref-summary-instructions"
              label={l('论文概览（Overview）补充指令', 'Overview Additional Instructions')}
            >
              <SettingsTextarea
                id="pq-pref-summary-instructions"
                rows={3}
                value={settings.summaryAdditionalInstructions}
                onChange={(event) => onSettingChange('summaryAdditionalInstructions', event.target.value)}
                placeholder={l(
                  '例如：重点关注控制方程、数值求解方案与计算耗时对比。',
                  'e.g. Highlight governing equations, numerical solvers, and runtime comparisons.',
                )}
              />
            </SettingsRow>
            <SettingsRow
              layout="inline"
              htmlFor="pq-pref-distill-lang"
              label={l('AI 提炼摘录卡输出语言', 'Note Distillation Output Language')}
              controlClassName="sm:w-64"
            >
              <SettingsSelect
                id="pq-pref-distill-lang"
                value={settings.noteDistillOutputLanguage}
                onChange={(event) => onSettingChange('noteDistillOutputLanguage', event.target.value)}
              >
                <option value="follow-excerpt">{l('跟随原文摘录语言', 'Follow Excerpt Language')}</option>
                <option value="follow-ui">{l('跟随界面语言（允许英文摘录→中文笔记）', 'Follow UI Language (allows EN excerpt → ZH note)')}</option>
                <option value="Simplified Chinese">{l('固定简体中文', 'Always Simplified Chinese')}</option>
                <option value="English">{l('固定英文', 'Always English')}</option>
              </SettingsSelect>
            </SettingsRow>
          </SettingsGroup>

          <SettingsField
            label={l('自定义科研模式', 'Custom Research Modes')}
            description={l(
              '使用声明式提示词扩展侧边栏科研模式。每个模式最多 450 tokens，始终受 L1 证据规则保护。',
              'Add declarative research modes for the sidebar. Each prompt is limited to 450 tokens and remains subject to the protected L1 evidence rules.',
            )}
          >
            <div className="space-y-2.5">
              {customSkillsDraftEntries.map(({ clientKey, skill }, index) => (
                <div key={clientKey} className="space-y-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3">
                  <div className="grid gap-2 sm:grid-cols-[1fr_1fr_1fr_auto]">
                    <SettingsInput
                      aria-label={l(`自定义科研模式 ${index + 1} ID`, `Custom research mode ${index + 1} ID`)}
                      value={skill.id}
                      placeholder="id"
                      onChange={(event) => updateCustomSkillEntry(clientKey, { id: event.target.value })}
                    />
                    <SettingsInput
                      aria-label={l(`自定义科研模式 ${index + 1} 命令`, `Custom research mode ${index + 1} command`)}
                      value={skill.command}
                      placeholder="/command"
                      className="font-mono"
                      onChange={(event) => updateCustomSkillEntry(clientKey, { command: event.target.value })}
                    />
                    <SettingsInput
                      aria-label={l(`自定义科研模式 ${index + 1} 名称`, `Custom research mode ${index + 1} label`)}
                      value={skill.label}
                      placeholder={l('名称', 'Label')}
                      onChange={(event) => updateCustomSkillEntry(clientKey, { label: event.target.value })}
                    />
                    <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={() => {
                      updateCustomSkills(customSkillsDraftEntries.filter((entry) => entry.clientKey !== clientKey));
                    }}>{l('删除', 'Delete')}</button>
                  </div>
                  <SettingsInput
                    aria-label={l(`自定义科研模式 ${index + 1} 简介`, `Custom research mode ${index + 1} summary`)}
                    value={skill.summary ?? ''}
                    placeholder={l('一句话用途说明（最多 160 字符）', 'One-line summary (max 160 chars)')}
                    onChange={(event) => updateCustomSkillEntry(clientKey, { summary: event.target.value })}
                  />
                  <SettingsTextarea
                    aria-label={l(`自定义科研模式 ${index + 1} 提示词`, `Custom research mode ${index + 1} prompt`)}
                    rows={3}
                    value={skill.promptDelta}
                    placeholder={l('声明式方法论提示词（最多 450 tokens）', 'Declarative method prompt (max 450 tokens)')}
                    onChange={(event) => updateCustomSkillEntry(clientKey, { promptDelta: event.target.value })}
                  />
                  <details className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2">
                    <summary className="cursor-pointer text-xs font-medium text-[var(--pq-text-muted)]">
                      {l('交互与引导设置（可选）', 'Interaction & prompt guidance (optional)')}
                    </summary>
                    <div className="mt-2 space-y-2">
                      <SettingsSelect
                        aria-label={l('输入策略', 'Input policy')}
                        value={skill.inputPolicy ?? 'optional'}
                        onChange={(event) => updateCustomSkillEntry(clientKey, { inputPolicy: event.target.value === 'required' ? 'required' : 'optional' })}
                      >
                        <option value="optional">{l('可直接运行（输入可选）', 'Ready to run (input optional)')}</option>
                        <option value="required">{l('需用户输入素材', 'User input required')}</option>
                      </SettingsSelect>
                      <SettingsInput
                        aria-label={l('输入框占位提示语', 'Input placeholder hint')}
                        value={skill.inputPlaceholder ?? ''}
                        placeholder={l('输入框占位提示语（最多 240 字符）', 'Input placeholder hint (max 240 chars)')}
                        onChange={(event) => updateCustomSkillEntry(clientKey, { inputPlaceholder: event.target.value })}
                      />
                      <SettingsTextarea
                        aria-label={l('空输入默认任务句', 'Default prompt when input is empty')}
                        rows={2}
                        value={skill.defaultPrompt ?? ''}
                        placeholder={l('留空直接运行时的默认任务句（最多 300 字符）', 'Default prompt when running with empty input (max 300 chars)')}
                        onChange={(event) => updateCustomSkillEntry(clientKey, { defaultPrompt: event.target.value })}
                      />
                    </div>
                  </details>
                </div>
              ))}
              {customSkillsValidation.errors.length > 0 ? (
                <div role="alert" className="rounded-[var(--pq-radius-sm)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs text-[var(--pq-danger)]">
                  {customSkillsValidation.errors.join('；')}
                </div>
              ) : null}
              {customSkillsImportError ? <div role="alert" className="text-xs text-[var(--pq-danger)]">{customSkillsImportError}</div> : null}
              <SettingsTextarea
                aria-label={l('导入自定义科研模式（JSON 或 YAML）', 'Import custom research modes (JSON or YAML)')}
                rows={3}
                value={customSkillsImportText}
                onChange={(event) => setCustomSkillsImportText(event.target.value)}
                placeholder={l('粘贴 JSON 或 YAML 后导入', 'Paste JSON or YAML to import')}
              />
              <div className="flex flex-wrap gap-2">
                <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={() => importCustomSkills(customSkillsImportText)} disabled={!customSkillsImportText.trim()}>{l('导入文本', 'Import text')}</button>
                <label className="pq-button cursor-pointer px-3 py-1.5 text-xs">
                  {l('导入文件', 'Import file')}
                  <input type="file" accept=".json,.yaml,.yml,application/json,text/yaml" className="hidden" onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    void file.text().then(importCustomSkills).catch((error) => setCustomSkillsImportError(String(error)));
                    event.currentTarget.value = '';
                  }} />
                </label>
                <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={addCustomSkill}>{l('新增', 'Add')}</button>
                <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={() => exportCustomSkills('json')} disabled={!customSkillsValidation.ok}>{l('导出 JSON', 'Export JSON')}</button>
                <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={() => exportCustomSkills('yaml')} disabled={!customSkillsValidation.ok}>{l('导出 YAML', 'Export YAML')}</button>
                <button type="button" className="pq-button px-3 py-1.5 text-xs" onClick={() => {
                  customSkillsDirtyRef.current = false;
                  lastCommittedCustomSkillsJsonRef.current = JSON.stringify([]);
                  setCustomSkillsImportError('');
                  setCustomSkillsDraftEntries([]);
                  onSettingChange('qaCustomResearchSkills', []);
                }}>{l('重置默认', 'Reset')}</button>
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
                  className="space-y-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3"
                >
                  <div className="grid gap-2 sm:grid-cols-[140px_1fr_auto]">
                    <SettingsInput
                      aria-label={l(`快捷模板 ${idx + 1} 指令`, `Quick template ${idx + 1} command`)}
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
                      className="font-mono"
                    />
                    <SettingsInput
                      aria-label={l(`快捷模板 ${idx + 1} 名称`, `Quick template ${idx + 1} label`)}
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
                      className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-1.5 text-xs font-medium text-[var(--pq-danger)] transition hover:border-[var(--pq-danger)]"
                    >
                      {l('删除', 'Delete')}
                    </button>
                  </div>
                  <SettingsTextarea
                    aria-label={l(`快捷模板 ${idx + 1} 提示词`, `Quick template ${idx + 1} prompt`)}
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
                  className="inline-flex items-center justify-center rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-3 py-1.5 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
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
                  className="pq-button px-3 py-1.5 text-xs"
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
