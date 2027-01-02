import { useCallback, useEffect, useRef, useState } from 'react';

import { invoke } from '../../platform/electron/core';
import {
  previewMcpClientSync,
  selectDirectory,
  runMcpHealthProbe,
  syncMcpBundledSkills,
  syncMcpClientConfigs,
} from '../../services/desktop';
import type {} from '../../shared/appSettingsContract';
import { Button } from '../../ui/button';
import { patchAppSettingsAndSync } from './appSettingsCache';
import { describeMcpRuntimeNotice, type McpRuntimeInfo } from './mcpRuntimeNotice';
import { AgentHealthStrip } from './mcp/AgentHealthStrip';
import { BundledSkillsCard } from './mcp/BundledSkillsCard';
import { McpClientsCard } from './mcp/McpClientsCard';
import { PqCliCard } from './mcp/PqCliCard';
import {
  formatMcpIpcError,
  isClientConfigured,
  statusPillClass,
  type AtomicSyncReport,
  type CliPathUpdateReport,
  type DetectedMcpClientInfo,
  type McpClientConfig as BaseMcpClientConfig,
  type McpClientSyncPreviewReport,
  type McpHealthProbeReport,
  type McpLaunchMode,
  type McpSnippetClient,
} from './mcp/types';
import { SettingsGroup, SettingsOptionGroup, SettingsRow, ToggleRow } from './settingsPrimitives';
import type { ReaderPreferencesLocalizer } from './settingsTypes';
import { useAppSettingsSnapshot } from './useAppSettings';

export type {
  AtomicSyncReport,
  AtomicSyncResultItem,
  CliEnvironmentIssue,
  CliPathShadower,
  CliPathUpdateReport,
  DetectedMcpClientInfo,
  McpClientSyncPreviewItem,
  McpClientSyncPreviewReport,
  McpCliStatus,
  McpHealthProbeReport,
  McpHealthProbeRow,
  McpSkillsStatus,
  SkillsTargetStatus,
} from './mcp/types';

interface McpClientConfig extends BaseMcpClientConfig {
  /** AppImage 挂载/稳定目录状态；旧版后端可能不返回。 */
  mcpRuntime?: McpRuntimeInfo;
}

const MCP_UPDATE_CLI_PATH_IPC = 'mcp_update_cli_path';

export function McpSettingsSection({
  active,
  l,
}: {
  active: boolean;
  l: ReaderPreferencesLocalizer;
}) {
  const appSettingsSnapshot = useAppSettingsSnapshot();
  const [config, setConfig] = useState<McpClientConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const [probing, setProbing] = useState(false);
  const [probeReport, setProbeReport] = useState<McpHealthProbeReport | null>(null);
  const [probeError, setProbeError] = useState('');

  const [client, setClient] = useState<McpSnippetClient>('proma');
  const [launchMode, setLaunchMode] = useState<McpLaunchMode>('standard');
  const launchModeInitRef = useRef(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');

  const [savingParallel, setSavingParallel] = useState(false);
  const [parallelError, setParallelError] = useState('');
  const [policyDirtyForClients, setPolicyDirtyForClients] = useState(false);

  const [selectedClientPaths, setSelectedClientPaths] = useState<string[]>([]);
  const clientSelectionInitRef = useRef(false);
  const [previewingClients, setPreviewingClients] = useState(false);
  const [previewReport, setPreviewReport] = useState<McpClientSyncPreviewReport | null>(null);
  const [previewFingerprints, setPreviewFingerprints] = useState<Record<string, string>>({});
  const previewRequestGenRef = useRef(0);
  const currentSyncSignatureRef = useRef('');
  const previewSignatureRef = useRef('');
  const [previewError, setPreviewError] = useState('');

  const [syncingClients, setSyncingClients] = useState(false);
  const [clientSyncReport, setClientSyncReport] = useState<AtomicSyncReport | null>(null);
  const [clientSyncError, setClientSyncError] = useState('');

  const [selectedSkillDirs, setSelectedSkillDirs] = useState<string[]>([]);
  const skillSelectionInitRef = useRef(false);
  const [syncingSkills, setSyncingSkills] = useState(false);
  const [skillsSyncReport, setSkillsSyncReport] = useState<AtomicSyncReport | null>(null);
  const [skillsSyncError, setSkillsSyncError] = useState('');

  const [updatingCliPath, setUpdatingCliPath] = useState(false);
  const [cliPathNotice, setCliPathNotice] = useState('');
  const [cliPathError, setCliPathError] = useState('');

  const invalidatePreview = useCallback(() => {
    previewRequestGenRef.current += 1;
    previewSignatureRef.current = '';
    setPreviewingClients(false);
    setPreviewReport(null);
    setPreviewFingerprints({});
    setPreviewError('');
  }, []);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await invoke<McpClientConfig>('mcp_get_client_config');
      setConfig(next);

      const detected = next.detectedClients ?? [];
      const configured = detected.filter(isClientConfigured);
      if (!launchModeInitRef.current && configured.length > 0) {
        launchModeInitRef.current = true;
        if (next.envFreeLauncher?.supported !== false && configured.every((item) => item.envFree === true)) {
          setLaunchMode('env-free');
        }
      }

      setSelectedClientPaths((prev) => {
        if (detected.length === 0) return [];
        const available = new Set(detected.map((item) => item.configPath));
        if (clientSelectionInitRef.current) {
          return prev.filter((item) => available.has(item));
        }
        clientSelectionInitRef.current = true;
        // Installed-but-unconfigured clients MUST default to UNCHECKED.
        const needingSync = configured.filter((item) => item.needsSync).map((item) => item.configPath);
        if (needingSync.length > 0) return needingSync;
        return configured.map((item) => item.configPath);
      });

      const skillTargets = next.skillsStatus?.targets ?? [];
      setSelectedSkillDirs((prev) => {
        if (skillTargets.length === 0) return [];
        const available = new Set(skillTargets.map((item) => item.targetDir));
        if (skillSelectionInitRef.current) {
          return prev.filter((item) => available.has(item));
        }
        skillSelectionInitRef.current = true;
        // Default-select ONLY standalone targets whose skill content is not in sync;
        // canonical-shared targets ALWAYS default to UNCHECKED.
        return skillTargets
          .filter((item) => {
            const isContentSynced = Boolean(item.contentInSync ?? item.inSync ?? item.strictInSync);
            const managementKind = item.managementKind ?? 'standalone';
            return managementKind === 'standalone' && !isContentSynced;
          })
          .map((item) => item.targetDir);
      });
    } catch (invokeError: unknown) {
      setError(invokeError instanceof Error ? invokeError.message : String(invokeError));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void loadConfig();
  }, [active, loadConfig]);

  const envFreeSupported = config?.envFreeLauncher?.supported !== false;
  const selectedLaunchMode: McpLaunchMode = envFreeSupported ? launchMode : 'standard';
  const snippet = selectedLaunchMode === 'env-free'
    ? (config?.envFreeSnippets?.[client] ?? config?.snippets[client] ?? '')
    : (config?.snippets[client] ?? '');
  const installed = config?.mode === 'installed';
  const runtimeNotice = config ? describeMcpRuntimeNotice(config.mcpRuntime, l) : null;
  const detectedClients: DetectedMcpClientInfo[] = config?.detectedClients ?? [];
  const configuredClients = detectedClients.filter(isClientConfigured);
  const allowParallelWrite = appSettingsSnapshot?.settings.mcpAllowParallelWrite
    ?? config?.mcpAllowParallelWrite
    ?? false;

  const currentSyncSignature = JSON.stringify({
    paths: [...selectedClientPaths].sort(), launchMode: selectedLaunchMode, allowParallelWrite,
  });
  useEffect(() => {
    currentSyncSignatureRef.current = currentSyncSignature;
    invalidatePreview();
  }, [currentSyncSignature, invalidatePreview]);

  if (!active) return null;

  const configuredPolicyDriftCount = configuredClients.filter((item) => {
    if (selectedLaunchMode === 'env-free') {
      if (!item.envFree) return true;
      if (!allowParallelWrite && item.hasParallelWrite) return true;
      return item.needsSync;
    }
    if (item.envFree) return true;
    if (item.hasParallelWrite !== allowParallelWrite) return true;
    return item.needsSync;
  }).length;
  const showPolicySyncBanner = configuredClients.length > 0 && (policyDirtyForClients || configuredPolicyDriftCount > 0);

  async function handleRunHealthProbe() {
    if (probing) return;
    setProbing(true);
    setProbeError('');
    try {
      const report = await runMcpHealthProbe({ timeoutMs: 5000 });
      setProbeReport(report);
    } catch (err: unknown) {
      setProbeError(formatMcpIpcError(err, l));
    } finally {
      setProbing(false);
    }
  }

  async function copySnippet() {
    if (!snippet) return;
    setCopied(false);
    setCopyError('');
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
    } catch {
      setCopyError(l('复制失败，请手动选择并复制配置。', 'Copy failed. Select and copy the configuration manually.'));
    }
  }

  async function handleToggleParallelWrite(nextChecked: boolean) {
    if (savingParallel) return;
    setSavingParallel(true);
    setParallelError('');
    invalidatePreview();
    try {
      const outcome = await patchAppSettingsAndSync({ mcpAllowParallelWrite: nextChecked });
      if (!outcome.ok) {
        setParallelError(
          l('保存并行写入设置失败，请重试。', 'Failed to save the parallel write setting. Please try again.'),
        );
      } else {
        if (configuredClients.length > 0) {
          setPolicyDirtyForClients(true);
        }
        await loadConfig();
      }
    } catch (patchError: unknown) {
      setParallelError(patchError instanceof Error ? patchError.message : String(patchError));
    } finally {
      setSavingParallel(false);
    }
  }

  function handleLaunchModeChange(nextMode: McpLaunchMode) {
    setLaunchMode(nextMode);
    setCopied(false);
    setCopyError('');
    invalidatePreview();
    if (configuredClients.length > 0) {
      setPolicyDirtyForClients(true);
    }
  }

  function toggleClientSelection(configPath: string) {
    invalidatePreview();
    setSelectedClientPaths((prev) =>
      prev.includes(configPath)
        ? prev.filter((item) => item !== configPath)
        : [...prev, configPath],
    );
  }

  function handleSelectClientPaths(paths: string[]) {
    invalidatePreview();
    setSelectedClientPaths([...new Set(paths)]);
  }

  async function handlePreviewSelectedClients() {
    if (previewingClients || selectedClientPaths.length === 0) return;
    const generation = ++previewRequestGenRef.current;
    const signature = currentSyncSignature;
    setPreviewingClients(true);
    setPreviewError('');
    try {
      const selectedItems = detectedClients.filter((item) => selectedClientPaths.includes(item.configPath));
      const targets = selectedItems.map((item) => ({
        id: item.id,
        configPath: item.configPath,
        label: item.label,
        format: item.format,
      }));
      const createMissing = selectedItems.some((item) => !isClientConfigured(item) || !item.exists);
      const report = await previewMcpClientSync({
        targets,
        launchMode: selectedLaunchMode,
        allowParallelWrite,
        createMissing,
      });
      if (generation !== previewRequestGenRef.current || signature !== currentSyncSignatureRef.current) return;
      setPreviewReport(report);
      previewSignatureRef.current = signature;
      const nextFingerprints: Record<string, string> = {};
      for (const item of report.items) {
        if (item.fingerprint) {
          nextFingerprints[item.configPath] = item.fingerprint;
        }
      }
      setPreviewFingerprints(nextFingerprints);
    } catch (err: unknown) {
      if (generation === previewRequestGenRef.current && signature === currentSyncSignatureRef.current) {
        setPreviewError(formatMcpIpcError(err, l));
      }
    } finally {
      if (generation === previewRequestGenRef.current) setPreviewingClients(false);
    }
  }

  async function syncClientList(
    itemsToSync: DetectedMcpClientInfo[],
    usePreviewFingerprints: boolean,
  ) {
    if (syncingClients || previewingClients || savingParallel || itemsToSync.length === 0) return;
    setSyncingClients(true);
    setClientSyncError('');
    setClientSyncReport(null);
    try {
      const targets = itemsToSync.map((item) => ({
        id: item.id,
        configPath: item.configPath,
        label: item.label,
        format: item.format,
      }));
      const createMissing = itemsToSync.some((item) => !isClientConfigured(item) || !item.exists);
      const generation = previewRequestGenRef.current;
      const signature = currentSyncSignature;
      let expectedFingerprints = usePreviewFingerprints && previewSignatureRef.current === signature
        ? previewFingerprints : {};
      const hasCompleteFingerprints = (fingerprints: Record<string, string>) => targets.every(
        (target) => typeof fingerprints[target.configPath] === 'string' && fingerprints[target.configPath].trim().length > 0,
      );
      if (!hasCompleteFingerprints(expectedFingerprints)) {
        const freshPreview = await previewMcpClientSync({
          targets, launchMode: selectedLaunchMode, allowParallelWrite, createMissing,
        });
        if (generation !== previewRequestGenRef.current || signature !== currentSyncSignatureRef.current) return;
        if (!freshPreview.ok) throw new Error(freshPreview.items.map((item) => item.error).filter(Boolean).join('\n'));
        expectedFingerprints = Object.fromEntries(freshPreview.items.map((item) => [item.configPath, item.fingerprint ?? '']));
        if (!hasCompleteFingerprints(expectedFingerprints)) throw new Error('CONFIG_CONFLICT: incomplete preview fingerprints');
      }
      const report = await syncMcpClientConfigs<AtomicSyncReport>({
        targets,
        launchMode: selectedLaunchMode,
        allowParallelWrite,
        createMissing,
        expectedFingerprints,
      });
      setClientSyncReport(report);
      if (report.ok) {
        setPolicyDirtyForClients(false);
        invalidatePreview();
      } else if (report.results.some((r) => r.error && /CONFIG_CONFLICT/i.test(r.error))) {
        setClientSyncError(
          l(
            '检测到目标配置文件在预览后发生外部修改，已拒绝覆盖。请重新点击“预览变更”后再应用。',
            'A target config file changed externally after preview and was not overwritten. Refresh preview before retrying.',
          ),
        );
      }
      await loadConfig();
    } catch (syncError: unknown) {
      setClientSyncError(formatMcpIpcError(syncError, l));
    } finally {
      setSyncingClients(false);
    }
  }

  async function handleSyncSelectedClients() {
    const selectedItems = detectedClients.filter((item) => selectedClientPaths.includes(item.configPath));
    await syncClientList(selectedItems, true);
  }

  async function handleSyncConfiguredFromPolicyBanner() {
    await syncClientList(configuredClients, false);
  }

  function toggleSkillDir(targetDir: string) {
    setSelectedSkillDirs((prev) =>
      prev.includes(targetDir)
        ? prev.filter((item) => item !== targetDir)
        : [...prev, targetDir],
    );
  }

  async function updateCustomSkillDirs(removeDir?: string) {
    if (syncingSkills) return;
    setSyncingSkills(true);
    setSkillsSyncError('');
    try {
      const current = appSettingsSnapshot?.settings.mcpCustomSkillDirs
        ?? (config?.skillsStatus?.targets ?? []).filter((target) => 'source' in target && target.source === 'custom').map((target) => target.targetDir);
      const selected = removeDir ? null : await selectDirectory(l('选择 Skills 目录', 'Select skills directory'));
      const trimmedSelected = selected?.trim() ?? '';
      if (!removeDir && !trimmedSelected) return;
      const dirs = removeDir
        ? current.filter((dir) => dir !== removeDir)
        : [...new Set([...current, trimmedSelected])];
      if (dirs.length > 16) throw new Error(l('最多可添加 16 个自定义目录。', 'Up to 16 custom directories are supported.'));
      const outcome = await patchAppSettingsAndSync({ mcpCustomSkillDirs: dirs });
      if (!outcome.ok) throw new Error(l('保存自定义目录失败。', 'Failed to save custom directories.'));
      if (trimmedSelected) setSelectedSkillDirs((prev) => [...new Set([...prev, trimmedSelected])]);
      if (removeDir) setSelectedSkillDirs((prev) => prev.filter((dir) => dir !== removeDir));
      await loadConfig();
    } catch (err: unknown) {
      setSkillsSyncError(formatMcpIpcError(err, l));
    } finally {
      setSyncingSkills(false);
    }
  }

  async function handleSyncSelectedSkills() {
    if (syncingSkills || selectedSkillDirs.length === 0) return;
    setSyncingSkills(true);
    setSkillsSyncError('');
    setSkillsSyncReport(null);
    try {
      const report = await syncMcpBundledSkills<AtomicSyncReport>({
        targetDirs: selectedSkillDirs,
      });
      setSkillsSyncReport(report);
      await loadConfig();
    } catch (syncError: unknown) {
      setSkillsSyncError(formatMcpIpcError(syncError, l));
    } finally {
      setSyncingSkills(false);
    }
  }

  async function handleUpdateCliPath(action: 'add' | 'remove' | 'fix-shims') {
    if (updatingCliPath) return;
    setUpdatingCliPath(true);
    setCliPathError('');
    setCliPathNotice('');
    try {
      const report = await invoke<CliPathUpdateReport>(MCP_UPDATE_CLI_PATH_IPC, { action });
      if (!report.ok) {
        setCliPathError(report.error || report.message);
      } else {
        setCliPathNotice(
          action === 'add'
            ? l('已将 pq CLI 加入当前用户 HKCU PATH，请重新打开终端生效。', 'Added pq CLI to current-user HKCU PATH. Open a new terminal to apply.')
            : action === 'remove'
              ? l('已从当前用户 HKCU PATH 移出 pq CLI 路径。', 'Removed pq CLI from current-user HKCU PATH.')
              : l('已完成桥接双垫片（pq.cmd + pq）与 PATH 修复。', 'Paired bridge shims (pq.cmd + pq) and user PATH updated.'),
        );
      }
      await loadConfig();
    } catch (updateError: unknown) {
      setCliPathError(formatMcpIpcError(updateError, l));
    } finally {
      setUpdatingCliPath(false);
    }
  }

  const runtimeDetailsNode = (
    <div className="space-y-2.5">
      <details open={config && !config.entryExists ? true : undefined}>
        <summary className="cursor-pointer text-xs font-medium text-[var(--pq-text)]">
          {l('运行环境详情', 'Runtime details')}
        </summary>
        <div className="mt-2.5 grid gap-3 md:grid-cols-2">
          <div className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-text-muted)]">
            <div className="font-medium text-[var(--pq-text)]">
              {installed ? l('已安装桌面版', 'Installed app') : l('开发模式', 'Development')}
            </div>
            <div className="mt-1 break-all font-mono text-[11px]">
              {config?.entry || l('正在读取服务路径', 'Reading the service path')}
            </div>
            {config?.toolNamesHash ? (
              <div className="mt-1 truncate font-mono text-[11px] text-[var(--pq-text-faint)]">
                {l('工具集哈希', 'Tool hash')}: {config.toolNamesHash.slice(0, 12)}
              </div>
            ) : null}
            {config && !config.entryExists ? (
              <div className="mt-1.5 text-[var(--pq-warning)]">
                {installed
                  ? l('安装包缺少 MCP 入口文件，请检查安装包或重新安装。', 'The installed package is missing the MCP entry. Check the package or reinstall.')
                  : l('开发目录缺少 MCP 入口文件，请检查源码目录。', 'The MCP entry is missing from the development directory. Check the source checkout.')}
              </div>
            ) : null}
          </div>
          <div className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-text-muted)]">
            <div>
              <span className="font-medium text-[var(--pq-text)]">{l('内嵌 Node', 'Embedded Node')}:</span>{' '}
              {config?.nodeVersion || '—'}
              {config ? ` · ${config.embeddedNodeSatisfiesSqlite ? l('兼容', 'Compatible') : l('低于 22.13', 'below 22.13')}` : ''}
            </div>
            <div className="mt-1">
              <span className="font-medium text-[var(--pq-text)]">{l('系统 Node', 'System Node')}:</span>{' '}
              {config?.systemNodeVersion || l('未检测到', 'Not detected')}
              {config?.systemNodeVersion
                ? ` · ${config.systemNodeSatisfiesSqlite ? l('兼容', 'Compatible') : l('需要 22.13 或更高', '22.13 or newer required')}`
                : ''}
            </div>
            <div className="mt-1.5 text-[11px] text-[var(--pq-text-faint)]">
              {installed
                ? l(
                  '安装版使用应用自带的 Electron 作为 Node 启动，不需要另装 Node.js。',
                  'The installed app launches this service with its Electron binary. A separate Node.js install is not required.',
                )
                : l(
                  '开发模式使用系统 Node。node:sqlite 需要 Node.js 22.13 或更高版本。',
                  'Development mode uses system Node. node:sqlite requires Node.js 22.13 or newer.',
                )}
            </div>
          </div>
        </div>
      </details>

      {runtimeNotice ? (
        <div
          role="status"
          className={`rounded-[var(--pq-radius-sm)] border px-3 py-2 text-xs leading-5 ${statusPillClass('warning')}`}
        >
          {runtimeNotice}
        </div>
      ) : null}
    </div>
  );

  return (
    <div className="space-y-6">
      {error ? (
        <div
          role="alert"
          className={`rounded-[var(--pq-radius-sm)] border px-3.5 py-2.5 text-xs leading-5 ${statusPillClass('error')}`}
        >
          {error}
        </div>
      ) : null}

      <AgentHealthStrip
        config={config}
        loading={loading}
        probing={probing}
        probeReport={probeReport}
        probeError={probeError}
        onRefresh={() => { void loadConfig(); }}
        onRunProbe={() => { void handleRunHealthProbe(); }}
        l={l}
      />

      <SettingsGroup
        title={l('写入安全与启动策略', 'Write Safety & Launch Strategy')}
        description={l(
          '控制桌面端运行期间外部 Agent 的并行写权限，以及同步到外部客户端的启动方式。',
          'Configure parallel write coordination while the desktop app is open and choose how synced clients launch PaperQuay MCP.',
        )}
        badge={
          <span
            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(
              allowParallelWrite ? 'accent' : 'info',
            )}`}
          >
            {allowParallelWrite
              ? l('自主并行写已启用', 'Parallel write enabled')
              : l('运行期默认只读保护', 'Read-only guard active')}
          </span>
        }
      >
        <div>
          <ToggleRow
            embedded
            title={l('允许外部 Agent 在桌面端运行时直接写入', 'Allow external agents to write directly while the desktop app is running')}
            description={l(
              '开启后标准模式配置会带上 PAPERQUAY_MCP_ALLOW_PARALLEL=1，免环境变量模式会自动读取桌面端设置。',
              'When enabled, Standard configs include PAPERQUAY_MCP_ALLOW_PARALLEL=1; Env-free clients inherit this desktop setting automatically.',
            )}
            checked={allowParallelWrite}
            onChange={(checked) => { void handleToggleParallelWrite(checked); }}
          />
          {parallelError ? (
            <div role="alert" className="px-4 pb-3 text-xs text-[var(--pq-danger)]">
              {parallelError}
            </div>
          ) : null}
        </div>

        <SettingsRow
          label={l('客户端启动模式', 'Client launch mode')}
          description={l(
            '切换后将作用于下方“一键写入/更新”及手动配置片段；切至免环境变量模式会自动清理旧的 PaperQuay 托管环境变量并保留用户自定义变量。',
            'Applies to both one-click client sync and manual snippets below. Switching to Env-free strips stale PaperQuay-managed env keys while preserving custom user env vars.',
          )}
        >
          <SettingsOptionGroup
            ariaLabel={l('MCP 启动模式', 'MCP launch mode')}
            value={selectedLaunchMode}
            onChange={handleLaunchModeChange}
            columns={2}
            options={[
              {
                value: 'standard',
                label: l('标准模式', 'Standard'),
                description: l('使用应用自带的运行环境（含 env 声明）', 'Use bundled runtime with explicit env block'),
              },
              {
                value: 'env-free',
                label: l('免环境变量兼容模式', 'Env-free compatible'),
                description: l('适用于不支持 env 配置的客户端', 'For clients that disallow env configuration'),
                disabled: !envFreeSupported,
              },
            ]}
          />
          {config?.envFreeLauncher?.supported === false ? (
            <p role="status" className="text-xs leading-5 text-[var(--pq-text-muted)]">
              {l('AppImage 暂不支持免环境变量模式，请使用标准模式。', 'Env-free mode is unavailable in AppImage. Use Standard mode.')}
            </p>
          ) : null}
          {selectedLaunchMode === 'env-free' && config?.envFreeLauncher?.systemNodePath ? (
            <p className="text-xs leading-5 text-[var(--pq-text-muted)]">
              {l('也可直接使用 Node.js 22.13 或更高版本运行 server.cjs，无需 env。', 'Direct Node.js 22.13+ execution of server.cjs is also supported without env.')}
            </p>
          ) : null}
        </SettingsRow>

        {showPolicySyncBanner ? (
          <div
            role="status"
            className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs ${statusPillClass('warning')}`}
          >
            <div className="min-w-0 flex-1 leading-5">
              {l(
                `当前写入/启动策略与 ${configuredPolicyDriftCount || configuredClients.length} 个已接入客户端存在差异，建议立即同步。`,
                `Current write/launch policy differs from ${configuredPolicyDriftCount || configuredClients.length} configured client(s). Sync to apply.`,
              )}
            </div>
            <Button
              size="sm"
              variant="primary"
              disabled={syncingClients || previewingClients || savingParallel}
              onClick={() => { void handleSyncConfiguredFromPolicyBanner(); }}
            >
              {syncingClients
                ? l('同步中...', 'Syncing...')
                : l('同步至已接入客户端', 'Sync to configured clients')}
            </Button>
          </div>
        ) : null}

        <SettingsRow>
          <details>
            <summary className="cursor-pointer text-xs font-medium text-[var(--pq-text-muted)]">
              {l('安全护栏说明（始终强制执行）', 'Security invariants (always enforced)')}
            </summary>
            <div
              role="note"
              className={`mt-2 rounded-[var(--pq-radius-sm)] border px-3 py-2 text-xs leading-5 ${statusPillClass('info')}`}
            >
              {l(
                '无论是否开启并行写入，MCP 与 pq CLI 仍严守零明文密钥（绝不读取/写入 API Key 或带凭证端点）与备份冷恢复期间禁写，笔记锚点（paperquay://anchor/<id>）与数据库外键完整性始终受保护。',
                'Regardless of parallel write mode, MCP and pq CLI strictly enforce zero plaintext secret access (no API key or credential-endpoint reads/writes), block writes during cold backup restore, and preserve note anchors and SQLite foreign-key integrity.',
              )}
            </div>
          </details>
        </SettingsRow>
      </SettingsGroup>

      <McpClientsCard
        detectedClients={detectedClients}
        selectedClientPaths={selectedClientPaths}
        onToggleClient={toggleClientSelection}
        onSelectClientPaths={handleSelectClientPaths}
        previewing={previewingClients}
        previewReport={previewReport}
        previewError={previewError}
        onPreviewSelected={() => { void handlePreviewSelectedClients(); }}
        syncing={syncingClients}
        syncReport={clientSyncReport}
        syncError={clientSyncError}
        onSyncSelected={() => { void handleSyncSelectedClients(); }}
        dataDir={config?.dataDir ?? ''}
        snippetClient={client}
        onSnippetClientChange={(nextClient) => {
          setClient(nextClient);
          setCopied(false);
          setCopyError('');
        }}
        snippet={snippet}
        copied={copied}
        copyError={copyError}
        onCopySnippet={() => { void copySnippet(); }}
        l={l}
      />

      <PqCliCard
        cliStatus={config?.cliStatus}
        updatingCliPath={updatingCliPath}
        cliPathNotice={cliPathNotice}
        cliPathError={cliPathError}
        onUpdateCliPath={(action) => { void handleUpdateCliPath(action); }}
        l={l}
      />

      <BundledSkillsCard
        skillsStatus={config?.skillsStatus}
        selectedSkillDirs={selectedSkillDirs}
        onToggleSkillDir={toggleSkillDir}
        syncingSkills={syncingSkills}
        skillsSyncReport={skillsSyncReport}
        skillsSyncError={skillsSyncError}
        onSyncSelectedSkills={() => { void handleSyncSelectedSkills(); }}
        onAddCustomDir={() => { void updateCustomSkillDirs(); }}
        onRemoveCustomDir={(dir) => { void updateCustomSkillDirs(dir); }}
        runtimeDetailsNode={runtimeDetailsNode}
        l={l}
      />
    </div>
  );
}
