import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

import { invoke } from '../../platform/electron/core';
import { Button } from '../../ui/button';
import { patchAppSettingsAndSync } from './appSettingsCache';
import { describeMcpRuntimeNotice, type McpRuntimeInfo } from './mcpRuntimeNotice';
import { SettingsField, SettingsOptionGroup, SettingsSelect, ToggleRow } from './settingsPrimitives';
import type { ReaderPreferencesLocalizer } from './settingsTypes';
import { useAppSettingsSnapshot } from './useAppSettings';

type McpSnippetClient = 'proma' | 'claude' | 'codex';

const MCP_SYNC_CLIENT_CONFIGS_IPC = 'mcp_sync_client_configs';
const MCP_SYNC_BUNDLED_SKILLS_IPC = 'mcp_sync_bundled_skills';
const MCP_UPDATE_CLI_PATH_IPC = 'mcp_update_cli_path';

export interface CliPathShadower {
  code: string;
  path: string;
  dir: string;
  name?: string;
  ext?: string;
  isManagedShim?: boolean;
  isPaperQuay?: boolean;
  reason: string;
  suggestion?: string;
}

export interface CliEnvironmentIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  path?: string;
  dir?: string;
  suggestion?: string;
}

export interface McpCliStatus {
  installed: boolean;
  available: boolean;
  entry: string;
  wrapperPath: string;
  wrapperExists: boolean;
  onPath: boolean;
  resolvedPathCommand?: string;
  pathCandidate?: string;
  healthy?: boolean;
  shadowers?: CliPathShadower[];
  issues?: CliEnvironmentIssue[];
  issueCodes?: string[];
  repairableShimDirs?: string[];
  userPathRegistered?: boolean;
  userPathSupported?: boolean;
  userPathInstallDir?: string;
}

export interface CliPathUpdateReport {
  ok: boolean;
  action: string;
  changed: boolean;
  message: string;
  error: string | null;
  cliStatus?: McpCliStatus;
}

export interface DetectedMcpClientInfo {
  id: string;
  clientType: string;
  label: string;
  configPath: string;
  format: 'proma-json' | 'mcpServers-json' | 'codex-toml';
  exists: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  installedVersion: string | null;
  installedToolCount: number | null;
  installedToolNamesHash: string | null;
  hasRunAsNode: boolean;
  hasParallelWrite: boolean;
  descriptionStale: boolean;
  stalePath: boolean;
  health: 'healthy' | 'warning' | 'error';
  needsSync: boolean;
  issues: string[];
  warnings: string[];
  notes: string[];
}

export interface SkillsTargetStatus {
  targetDir: string;
  exists: boolean;
  inSync: boolean;
  strictInSync: boolean;
  missing: string[];
  changed: string[];
  missingMeta: string[];
  staleMeta: string[];
  orphaned: string[];
  needsSync: boolean;
}

export interface McpSkillsStatus {
  sourceDir: string;
  sourceExists: boolean;
  version: string;
  sourceSkillNames: string[];
  targets: SkillsTargetStatus[];
  allInSync: boolean;
  anyNeedsSync: boolean;
}

export interface AtomicSyncResultItem {
  target: string;
  label?: string;
  status: 'updated' | 'up-to-date' | 'failed';
  backupPath: string | null;
  error: string | null;
  syncedSkills?: string[];
}

export interface AtomicSyncReport {
  ok: boolean;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  results: AtomicSyncResultItem[];
}

interface McpClientConfig {
  mode: 'installed' | 'development';
  entry: string;
  entryExists: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  mcpAllowParallelWrite?: boolean;
  dataDir: string;
  nodeVersion: string;
  embeddedNodeSatisfiesSqlite: boolean;
  systemNodeVersion: string | null;
  systemNodeSatisfiesSqlite: boolean;
  launchHint: string;
  snippets: Record<McpSnippetClient, string>;
  envFreeLauncher?: { supported: boolean; mode?: string; reason?: string; systemNodePath?: string; systemNodeVersion?: string };
  envFreeSnippets?: Record<McpSnippetClient, string>;
  /** AppImage 挂载/稳定目录状态；旧版后端可能不返回。 */
  mcpRuntime?: McpRuntimeInfo;
  bundleVersion?: string | null;
  toolCount?: number;
  toolNamesHash?: string;
  bundleProblems?: string[];
  cliStatus?: McpCliStatus;
  detectedClients?: DetectedMcpClientInfo[];
  skillsStatus?: McpSkillsStatus;
}

function formatSyncError(error: unknown, l: ReaderPreferencesLocalizer): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Unsupported Electron command/i.test(message)) {
    return l(
      '当前后端尚未启用一键同步通道，请升级应用或在终端运行 sync 脚本。',
      'One-click sync IPC is not enabled in this backend build yet. Update the app or run the CLI sync script.',
    );
  }
  return message;
}

function healthBadgeClass(health: 'healthy' | 'warning' | 'error'): string {
  if (health === 'error') {
    return 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]';
  }
  if (health === 'warning') {
    return 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
  }
  return 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]';
}

function syncItemBadgeClass(status: AtomicSyncResultItem['status']): string {
  if (status === 'failed') return healthBadgeClass('error');
  if (status === 'updated') return healthBadgeClass('healthy');
  return 'border-[var(--pq-border)] bg-[var(--pq-surface-1)] text-[var(--pq-text-muted)]';
}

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
  const [client, setClient] = useState<McpSnippetClient>('proma');
  const [launchMode, setLaunchMode] = useState<'standard' | 'env-free'>('standard');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [savingParallel, setSavingParallel] = useState(false);
  const [parallelError, setParallelError] = useState('');
  const [selectedClientPaths, setSelectedClientPaths] = useState<string[]>([]);
  const [syncingClients, setSyncingClients] = useState(false);
  const [clientSyncReport, setClientSyncReport] = useState<AtomicSyncReport | null>(null);
  const [clientSyncError, setClientSyncError] = useState('');
  const [syncingSkills, setSyncingSkills] = useState(false);
  const [skillsSyncReport, setSkillsSyncReport] = useState<AtomicSyncReport | null>(null);
  const [skillsSyncError, setSkillsSyncError] = useState('');
  const [updatingCliPath, setUpdatingCliPath] = useState(false);
  const [cliPathNotice, setCliPathNotice] = useState('');
  const [cliPathError, setCliPathError] = useState('');

  const loadConfig = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const next = await invoke<McpClientConfig>('mcp_get_client_config');
      setConfig(next);
      const detected = next.detectedClients ?? [];
      setSelectedClientPaths((prev) => {
        if (detected.length === 0) return [];
        const available = new Set(detected.map((item) => item.configPath));
        const kept = prev.filter((item) => available.has(item));
        if (kept.length > 0) return kept;
        const needingSync = detected.filter((item) => item.needsSync).map((item) => item.configPath);
        return needingSync.length > 0 ? needingSync : detected.map((item) => item.configPath);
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

  if (!active) return null;

  const envFreeSupported = config?.envFreeLauncher?.supported !== false;
  const selectedLaunchMode = envFreeSupported ? launchMode : 'standard';
  const snippet = selectedLaunchMode === 'env-free'
    ? (config?.envFreeSnippets?.[client] ?? config?.snippets[client] ?? '')
    : (config?.snippets[client] ?? '');
  const installed = config?.mode === 'installed';
  const runtimeNotice = config ? describeMcpRuntimeNotice(config.mcpRuntime, l) : null;
  const bundleProblems = config?.bundleProblems ?? [];
  const bundleHealthy = Boolean(config?.entryExists) && bundleProblems.length === 0;
  const detectedClients = config?.detectedClients ?? [];
  const skillsStatus = config?.skillsStatus;
  const cliStatus = config?.cliStatus;
  const cliShadowers = cliStatus?.shadowers ?? [];
  const cliIssues = cliStatus?.issues ?? [];
  const cliHasErrors = cliShadowers.length > 0 || cliIssues.some((item) => item.severity === 'error');
  const cliHealth: 'healthy' | 'warning' | 'error' = !cliStatus?.available
    ? 'warning'
    : cliHasErrors
      ? 'error'
      : cliIssues.length > 0 || cliStatus.healthy === false
        ? 'warning'
        : 'healthy';
  const cliUserPathRegistered = Boolean(cliStatus?.userPathRegistered);
  const cliUserPathSupported = cliStatus?.userPathSupported !== false;
  const allowParallelWrite = appSettingsSnapshot?.settings.mcpAllowParallelWrite
    ?? config?.mcpAllowParallelWrite
    ?? false;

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
    try {
      const outcome = await patchAppSettingsAndSync({ mcpAllowParallelWrite: nextChecked });
      if (!outcome.ok) {
        setParallelError(
          l('保存并行写入设置失败，请重试。', 'Failed to save the parallel write setting. Please try again.'),
        );
      } else {
        await loadConfig();
      }
    } catch (patchError: unknown) {
      setParallelError(patchError instanceof Error ? patchError.message : String(patchError));
    } finally {
      setSavingParallel(false);
    }
  }

  function toggleClientSelection(configPath: string) {
    setSelectedClientPaths((prev) =>
      prev.includes(configPath)
        ? prev.filter((item) => item !== configPath)
        : [...prev, configPath],
    );
  }

  async function handleSyncSelectedClients() {
    if (syncingClients || selectedClientPaths.length === 0) return;
    setSyncingClients(true);
    setClientSyncError('');
    setClientSyncReport(null);
    try {
      const targets = detectedClients
        .filter((item) => selectedClientPaths.includes(item.configPath))
        .map((item) => ({
          configPath: item.configPath,
          label: item.label,
          format: item.format,
        }));
      const report = await invoke<AtomicSyncReport>(MCP_SYNC_CLIENT_CONFIGS_IPC, {
        targets,
        launchMode: selectedLaunchMode,
        allowParallelWrite,
      });
      setClientSyncReport(report);
      await loadConfig();
    } catch (syncError: unknown) {
      setClientSyncError(formatSyncError(syncError, l));
    } finally {
      setSyncingClients(false);
    }
  }

  async function handleSyncBundledSkills() {
    if (syncingSkills) return;
    setSyncingSkills(true);
    setSkillsSyncError('');
    setSkillsSyncReport(null);
    try {
      const targetDirs = (skillsStatus?.targets ?? []).map((item) => item.targetDir);
      const report = await invoke<AtomicSyncReport>(MCP_SYNC_BUNDLED_SKILLS_IPC, {
        targetDirs: targetDirs.length > 0 ? targetDirs : undefined,
      });
      setSkillsSyncReport(report);
      await loadConfig();
    } catch (syncError: unknown) {
      setSkillsSyncError(formatSyncError(syncError, l));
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
      setCliPathError(formatSyncError(updateError, l));
    } finally {
      setUpdatingCliPath(false);
    }
  }

  return (
    <SettingsField
      label={l('MCP 服务与 CLI', 'MCP Service & CLI')}
      description={l(
        '把随安装包发布的知识库服务与内置 Skills 接给外部 Agent。安装版用应用自带的 Electron 作为 Node 启动，不需要另装 Node.js。',
        'Connect the packaged knowledge service and bundled skills to external agents. Installed builds launch it with the app Electron binary, so a separate Node.js install is not required.',
      )}
    >
      {error ? (
        <div
          role="alert"
          className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-danger)]"
        >
          {error}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs font-medium text-[var(--pq-text-muted)]">
          {l('打包状态与本机巡检', 'Bundle status & local diagnostics')}
        </div>
        <Button
          size="sm"
          onClick={() => { void loadConfig(); }}
          disabled={loading}
        >
          <RefreshCw
            className={loading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'}
            strokeWidth={1.8}
          />
          {loading ? l('巡检中...', 'Checking...') : l('重新巡检', 'Refresh')}
        </Button>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <div className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-text-muted)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-[var(--pq-text)]">
              {l('打包 MCP 能力', 'Packaged MCP Bundle')}
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${healthBadgeClass(
                !config ? 'warning' : bundleHealthy ? 'healthy' : 'error',
              )}`}
            >
              {!config
                ? l('读取中', 'Loading')
                : bundleHealthy
                  ? l('完整性正常', 'Integrity OK')
                  : l('存在异常', 'Issues found')}
            </span>
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--pq-text-faint)]">{l('版本', 'Version')}</div>
              <div className="font-mono text-xs font-semibold text-[var(--pq-text)]">
                {config?.bundleVersion ? `v${config.bundleVersion}` : '—'}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-[11px] text-[var(--pq-text-faint)]">{l('工具数', 'Tools')}</div>
              <div className="font-mono text-xs font-semibold text-[var(--pq-text)]">
                {typeof config?.toolCount === 'number' ? config.toolCount : '—'}
              </div>
            </div>
          </div>
          {config?.toolNamesHash ? (
            <div className="mt-1.5 truncate font-mono text-[11px] text-[var(--pq-text-faint)]">
              {l('工具集哈希', 'Tool hash')}: {config.toolNamesHash.slice(0, 12)}
            </div>
          ) : null}
          {bundleProblems.length > 0 ? (
            <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] text-[var(--pq-danger)]">
              {bundleProblems.slice(0, 4).map((problem) => (
                <li key={problem} className="break-words">{problem}</li>
              ))}
            </ul>
          ) : null}
        </div>

        <div className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-text-muted)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-[var(--pq-text)]">
              {l('pq CLI 状态', 'pq CLI Status')}
            </span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${healthBadgeClass(cliHealth)}`}
            >
              {!cliStatus?.available
                ? l('未检测到 CLI 包', 'Not installed')
                : cliHasErrors
                  ? l('PATH 存在遮蔽冲突', 'PATH conflict')
                  : cliHealth === 'warning'
                    ? l('待配置', 'Needs setup')
                    : l('已就绪', 'Available')}
            </span>
          </div>
          <div className="mt-2 space-y-1.5 text-[11px]">
            <div>
              <span className="font-medium text-[var(--pq-text)]">{l('PATH 注册', 'PATH status')}:</span>{' '}
              {cliStatus?.onPath
                ? l('已在当前 PATH 中可用', 'Available on PATH')
                : cliUserPathRegistered
                  ? l('已写入 HKCU PATH（重开终端生效）', 'Registered in HKCU PATH (reopen terminal)')
                  : l('未加入 PATH', 'Not on PATH')}
            </div>
            {cliStatus?.resolvedPathCommand ? (
              <div className="break-all">
                <span className="font-medium text-[var(--pq-text)]">{l('命中路径', 'Resolved command')}:</span>{' '}
                <span className="font-mono text-[var(--pq-text-faint)]">{cliStatus.resolvedPathCommand}</span>
              </div>
            ) : null}
            {cliStatus?.entry ? (
              <div className="break-all font-mono text-[var(--pq-text-faint)]">
                {cliStatus.entry}
              </div>
            ) : null}
            {cliShadowers.length > 0 || cliIssues.length > 0 ? (
              <div
                role="alert"
                className={`mt-1.5 rounded-[var(--pq-radius-sm)] border px-2.5 py-2 text-[11px] leading-4 ${
                  cliHasErrors
                    ? 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]'
                    : 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]'
                }`}
              >
                <div className="font-medium">
                  {cliShadowers.length > 0
                    ? l('检测到 PATH 遮蔽或冲突', 'PATH shadowing or conflict detected')
                    : l('CLI 环境提示', 'CLI environment notice')}
                </div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4">
                  {cliShadowers.map((shadower) => (
                    <li key={`${shadower.code}:${shadower.path}`} className="break-words">
                      <span className="font-mono">{shadower.path}</span> — {shadower.reason}
                    </li>
                  ))}
                  {cliIssues
                    .filter((issue) => !cliShadowers.some((s) => s.code === issue.code && s.path === issue.path))
                    .slice(0, 3)
                    .map((issue) => (
                      <li key={`${issue.code}:${issue.message}`} className="break-words">
                        [{issue.code}] {issue.message}
                      </li>
                    ))}
                </ul>
              </div>
            ) : null}
            {cliStatus?.available ? (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={updatingCliPath || !cliUserPathSupported}
                  onClick={() => { void handleUpdateCliPath(cliUserPathRegistered ? 'remove' : 'add'); }}
                >
                  {updatingCliPath
                    ? l('处理中...', 'Updating...')
                    : cliUserPathRegistered
                      ? l('移出当前用户 PATH', 'Remove from user PATH')
                      : l('加入当前用户 PATH', 'Add to user PATH')}
                </Button>
                <Button
                  size="sm"
                  variant={cliShadowers.length > 0 ? 'primary' : undefined}
                  disabled={updatingCliPath}
                  onClick={() => { void handleUpdateCliPath('fix-shims'); }}
                >
                  {l('一键修复桥接垫片', 'Fix bridge shims')}
                </Button>
              </div>
            ) : (
              <div className="text-[var(--pq-text-faint)]">
                {l(
                  '安装包含 cli.cjs 的正式版本后，可直接通过 pq 命令执行批量索引与检索。',
                  'Once a build with cli.cjs is installed, use the pq command for batch indexing and search.',
                )}
              </div>
            )}
            {cliPathNotice ? (
              <div
                role="status"
                className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-2.5 py-1.5 text-[11px] text-[var(--pq-success)]"
              >
                {cliPathNotice}
              </div>
            ) : null}
            {cliPathError ? (
              <div
                role="alert"
                className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-2.5 py-1.5 text-[11px] text-[var(--pq-danger)]"
              >
                {cliPathError}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="space-y-2 border-t border-[var(--pq-border-soft)] pt-3.5">
        <ToggleRow
          title={l('允许外部 Agent 在桌面端运行时直接写入', 'Allow external agents to write directly while the desktop app is running')}
          description={l(
            '开启后生成的配置与同步结果会带上 PAPERQUAY_MCP_ALLOW_PARALLEL=1，放开桌面端运行时的自主并行写入协调。',
            'When enabled, generated configs and synced clients include PAPERQUAY_MCP_ALLOW_PARALLEL=1 for parallel write coordination while the desktop app is open.',
          )}
          checked={allowParallelWrite}
          onChange={(checked) => { void handleToggleParallelWrite(checked); }}
        />
        <div
          role="note"
          className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-info)]"
        >
          {l(
            '安全提示：无论是否开启，仍严守零明文密钥（绝不读取/写入 API Key 或带凭证端点）与备份冷恢复期间禁写，笔记锚点与数据库外键完整性始终受保护。',
            'Security boundary: zero plaintext secret access (no API key or credential-endpoint reads/writes) and write blocking during cold backup restore always remain enforced, along with note anchor and SQLite foreign-key integrity.',
          )}
        </div>
        {parallelError ? (
          <div role="alert" className="text-xs text-[var(--pq-danger)]">{parallelError}</div>
        ) : null}
      </div>

      <div className="space-y-2.5 border-t border-[var(--pq-border-soft)] pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--pq-text)]">
              {l('探测到的外部 MCP 客户端', 'Detected External MCP Clients')}
            </div>
            <div className="text-xs text-[var(--pq-text-muted)]">
              {l(
                '检查 Antigravity、Claude Code、Claude Desktop、Codex、Cursor 与 Proma 的路径、版本与环境漂移。',
                'Inspects Antigravity, Claude Code, Claude Desktop, Codex, Cursor, and Proma for path, version, and env drift.',
              )}
            </div>
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={syncingClients || selectedClientPaths.length === 0}
            onClick={() => { void handleSyncSelectedClients(); }}
          >
            {syncingClients
              ? l('更新中...', 'Updating...')
              : l('一键更新选中客户端配置（写前留 .bak）', 'Update selected client configs (creates .bak backup)')}
          </Button>
        </div>

        {detectedClients.length === 0 ? (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 text-xs text-[var(--pq-text-muted)]">
            {l(
              '暂未在本机探测到已配置 paperquay 的外部 Agent 客户端，可使用下方配置片段手动接入。',
              'No external agent client configured with paperquay was detected on this machine. Use the snippets below for initial setup.',
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {detectedClients.map((item) => {
              const checked = selectedClientPaths.includes(item.configPath);
              const detailMessages = [...item.issues, ...item.warnings];
              return (
                <label
                  key={item.id}
                  className="flex cursor-pointer items-start gap-2.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs leading-5"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleClientSelection(item.configPath)}
                    className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--pq-accent)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-[var(--pq-text)]">{item.label}</span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${healthBadgeClass(item.health)}`}
                      >
                        {item.health === 'healthy'
                          ? l('健康', 'Healthy')
                          : item.health === 'error'
                            ? l('异常', 'Error')
                            : l('需同步', 'Needs sync')}
                      </span>
                      {item.hasParallelWrite ? (
                        <span className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)]">
                          {l('并行写已开启', 'Parallel write on')}
                        </span>
                      ) : null}
                      {item.installedVersion ? (
                        <span className="font-mono text-[11px] text-[var(--pq-text-faint)]">
                          v{item.installedVersion}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-0.5 break-all font-mono text-[11px] text-[var(--pq-text-faint)]">
                      {item.configPath}
                    </div>
                    {detailMessages.length > 0 ? (
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[var(--pq-text-muted)]">
                        {detailMessages.slice(0, 3).map((msg) => (
                          <li key={msg} className="break-words">{msg}</li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
        )}

        {clientSyncError ? (
          <div role="alert" className="text-xs text-[var(--pq-danger)]">{clientSyncError}</div>
        ) : null}

        {clientSyncReport ? (
          <div
            role="status"
            className="space-y-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs"
          >
            <div className="font-medium text-[var(--pq-text)]">
              {l(
                `客户端同步完成：更新 ${clientSyncReport.updatedCount}、已是最新 ${clientSyncReport.skippedCount}、失败 ${clientSyncReport.failedCount}`,
                `Client sync finished: ${clientSyncReport.updatedCount} updated, ${clientSyncReport.skippedCount} up to date, ${clientSyncReport.failedCount} failed`,
              )}
            </div>
            <div className="space-y-1">
              {clientSyncReport.results.map((result) => (
                <div key={result.target} className="flex flex-wrap items-start justify-between gap-2 text-[11px]">
                  <div className="min-w-0 flex-1 break-all font-mono text-[var(--pq-text-muted)]">
                    {result.label || result.target}
                    {result.backupPath ? (
                      <span className="ml-1.5 text-[var(--pq-text-faint)]">
                        ({l('备份', 'backup')}: {result.backupPath})
                      </span>
                    ) : null}
                    {result.error ? (
                      <span className="ml-1.5 text-[var(--pq-danger)]">· {result.error}</span>
                    ) : null}
                  </div>
                  <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${syncItemBadgeClass(result.status)}`}>
                    {result.status === 'updated'
                      ? l('已更新', 'Updated')
                      : result.status === 'failed'
                        ? l('失败', 'Failed')
                        : l('已是最新', 'Up to date')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="space-y-2.5 border-t border-[var(--pq-border-soft)] pt-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13px] font-medium text-[var(--pq-text)]">
              {l('内置 Skills 同步状态', 'Bundled Skills Sync')}
            </div>
            <div className="text-xs text-[var(--pq-text-muted)]">
              {skillsStatus?.sourceExists
                ? l(
                  `内置 ${skillsStatus.sourceSkillNames.length} 套 PaperQuay Skills（v${skillsStatus.version}），支持逐目标原子同步。`,
                  `${skillsStatus.sourceSkillNames.length} bundled PaperQuay skills (v${skillsStatus.version}) ready for atomic per-target sync.`,
                )
                : l(
                  '当前构建未附带内置 Skills 源目录。',
                  'No bundled skills source directory was found in this build.',
                )}
            </div>
          </div>
          <Button
            size="sm"
            disabled={syncingSkills || !skillsStatus?.sourceExists || (skillsStatus?.targets.length ?? 0) === 0}
            onClick={() => { void handleSyncBundledSkills(); }}
          >
            {syncingSkills
              ? l('同步中...', 'Syncing...')
              : l('一键同步内置 Skills（写前留 .bak）', 'Sync bundled Skills (creates .bak backup)')}
          </Button>
        </div>

        {skillsStatus && skillsStatus.targets.length > 0 ? (
          <div className="space-y-1.5">
            {skillsStatus.targets.map((target) => (
              <div
                key={target.targetDir}
                className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="break-all font-mono text-[11px] text-[var(--pq-text)]">{target.targetDir}</div>
                  {target.needsSync ? (
                    <div className="mt-0.5 text-[11px] text-[var(--pq-text-muted)]">
                      {l(
                        `缺失 ${target.missing.length} · 内容差异 ${target.changed.length} · 版本过期 ${target.staleMeta.length + target.missingMeta.length} · 多余 ${target.orphaned.length}`,
                        `Missing ${target.missing.length} · Changed ${target.changed.length} · Version drift ${target.staleMeta.length + target.missingMeta.length} · Orphaned ${target.orphaned.length}`,
                      )}
                    </div>
                  ) : null}
                </div>
                <span
                  className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${healthBadgeClass(
                    target.strictInSync ? 'healthy' : 'warning',
                  )}`}
                >
                  {target.strictInSync ? l('已同步', 'In sync') : l('待同步', 'Needs sync')}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 text-xs text-[var(--pq-text-muted)]">
            {l(
              '未探测到本机 Skills 目标目录（如 ~/.agent-skills-canonical 或 ~/.claude/skills）。',
              'No local skills target directory (such as ~/.agent-skills-canonical or ~/.claude/skills) was detected.',
            )}
          </div>
        )}

        {skillsSyncError ? (
          <div role="alert" className="text-xs text-[var(--pq-danger)]">{skillsSyncError}</div>
        ) : null}

        {skillsSyncReport ? (
          <div
            role="status"
            className="space-y-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs"
          >
            <div className="font-medium text-[var(--pq-text)]">
              {l(
                `Skills 同步完成：更新 ${skillsSyncReport.updatedCount}、已是最新 ${skillsSyncReport.skippedCount}、失败 ${skillsSyncReport.failedCount}`,
                `Skills sync finished: ${skillsSyncReport.updatedCount} updated, ${skillsSyncReport.skippedCount} up to date, ${skillsSyncReport.failedCount} failed`,
              )}
            </div>
            <div className="space-y-1">
              {skillsSyncReport.results.map((result) => (
                <div key={result.target} className="flex flex-wrap items-start justify-between gap-2 text-[11px]">
                  <div className="min-w-0 flex-1 break-all font-mono text-[var(--pq-text-muted)]">
                    {result.target}
                    {result.backupPath ? (
                      <span className="ml-1.5 text-[var(--pq-text-faint)]">
                        ({l('备份', 'backup')}: {result.backupPath})
                      </span>
                    ) : null}
                    {result.error ? (
                      <span className="ml-1.5 text-[var(--pq-danger)]">· {result.error}</span>
                    ) : null}
                  </div>
                  <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${syncItemBadgeClass(result.status)}`}>
                    {result.status === 'updated'
                      ? l('已同步', 'Synced')
                      : result.status === 'failed'
                        ? l('失败', 'Failed')
                        : l('已是最新', 'Up to date')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <details open={config && !config.entryExists ? true : undefined}>
        <summary className="cursor-pointer text-sm">{l('运行环境详情', 'Runtime details')}</summary>
        <div className="mt-2 grid gap-3 md:grid-cols-2">
          <div className="min-w-0 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-text-muted)]">
            <div className="font-medium text-[var(--pq-text)]">
              {installed ? l('已安装桌面版', 'Installed app') : l('开发模式', 'Development')}
            </div>
            <div className="mt-1 break-all font-mono text-[11px]">{config?.entry || l('正在读取服务路径', 'Reading the service path')}</div>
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
          className="rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-warning)]"
        >
          {runtimeNotice}
        </div>
      ) : null}

      <div className="space-y-2">
        <SettingsOptionGroup
          ariaLabel={l('MCP 启动模式', 'MCP launch mode')}
          value={selectedLaunchMode}
          onChange={setLaunchMode}
          columns={2}
          options={[
            {
              value: 'standard',
              label: l('标准模式', 'Standard'),
              description: l('使用应用自带的运行环境', 'Use the bundled runtime'),
            },
            {
              value: 'env-free',
              label: l('免环境变量兼容模式', 'Env-free compatible'),
              description: l('适用于不允许 env 配置的客户端', 'For clients that disallow env configuration'),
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
      </div>

      <div className="space-y-2.5 border-t border-[var(--pq-border-soft)] pt-3.5">
        <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
          {l(
            `片段已带上当前数据目录 ${config?.dataDir || '（读取后显示）'}。外部 Agent 若要改用其他目录，替换 args 里的 --data-dir 值。`,
            `The snippet includes the current data directory ${config?.dataDir || '(shown after load)'}. Replace the --data-dir value if an external agent should use another directory.`,
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="pq-mcp-client-select" className="sr-only">
            {l('MCP 客户端', 'MCP client')}
          </label>
          <SettingsSelect
            id="pq-mcp-client-select"
            aria-label={l('MCP 客户端', 'MCP client')}
            value={client}
            onChange={(event) => {
              setClient(event.target.value as McpSnippetClient);
              setCopied(false);
              setCopyError('');
            }}
            className="max-w-xs"
          >
            <option value="proma">Proma</option>
            <option value="claude">Claude / Cursor / Antigravity (mcpServers)</option>
            <option value="codex">Codex (TOML)</option>
          </SettingsSelect>
          <Button
            onClick={() => { void copySnippet(); }}
            disabled={!snippet}
          >
            {copied ? l('已复制', 'Copied') : l('复制配置', 'Copy config')}
          </Button>
        </div>
        {copyError ? <div role="alert" className="text-xs text-[var(--pq-danger)]">{copyError}</div> : null}
        <label htmlFor="pq-mcp-client-snippet" className="sr-only">
          {l('MCP 客户端配置', 'MCP client configuration')}
        </label>
        <textarea
          id="pq-mcp-client-snippet"
          readOnly
          value={snippet}
          aria-label={l('MCP 客户端配置', 'MCP client configuration')}
          className="pq-input h-56 w-full px-3 py-2 font-mono text-xs leading-5 text-[var(--pq-text-muted)]"
        />
      </div>
    </SettingsField>
  );
}
