import type { McpRuntimeInfo } from '../mcpRuntimeNotice';
import type { ReaderPreferencesLocalizer } from '../settingsTypes';

export type McpSnippetClient = 'proma' | 'claude' | 'codex';
export type McpLaunchMode = 'standard' | 'env-free';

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
  configured?: boolean;
  status?: 'healthy' | 'needs-sync' | 'error' | 'not-configured';
  envFree?: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  installedVersion: string | null;
  installedToolCount: number | null;
  installedToolNamesHash: string | null;
  hasRunAsNode: boolean;
  hasParallelWrite: boolean;
  descriptionStale: boolean;
  metadataOnlyDrift?: boolean;
  stalePath: boolean;
  health: 'healthy' | 'info' | 'warning' | 'error' | 'not-configured';
  needsSync: boolean;
  issues: string[];
  warnings: string[];
  notes: string[];
}

export interface SkillsTargetStatus {
  targetDir: string;
  source?: 'auto' | 'custom';
  exists: boolean;
  inSync: boolean;
  contentInSync?: boolean;
  metadataOnlyDrift?: boolean;
  strictInSync: boolean;
  missing: string[];
  changed: string[];
  missingMeta: string[];
  staleMeta: string[];
  orphaned: string[];
  needsSync: boolean;
  maxHardlinkCount?: number;
  hasHardlinks?: boolean;
  referencedByLinks?: string[];
  managementKind?: 'canonical-shared' | 'standalone';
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
  newFilesCreatedInHardlinkedTarget?: string[];
  removedFilesInHardlinkedTarget?: string[];
}

export interface AtomicSyncReport {
  ok: boolean;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  results: AtomicSyncResultItem[];
}

export interface McpClientSyncPreviewItem {
  id: string;
  label: string;
  configPath: string;
  format: 'proma-json' | 'mcpServers-json' | 'codex-toml';
  action: 'create' | 'insert' | 'update' | 'up-to-date' | 'error';
  beforeSnippet: string;
  afterSnippet: string;
  fingerprint: string;
  error: string | null;
}

export interface McpClientSyncPreviewReport {
  ok: boolean;
  items: McpClientSyncPreviewItem[];
}

export interface McpHealthProbeRow {
  id: 'env' | 'mcpHandshake' | 'storage';
  ok: boolean;
  status: 'pass' | 'warn' | 'fail';
  durationMs: number;
  summary: string;
  detail: string;
  metrics?: Record<string, string | number | boolean | null>;
}

export interface McpHealthProbeReport {
  ok: boolean;
  checkedAt: string;
  totalDurationMs: number;
  probes: {
    env: McpHealthProbeRow;
    mcpHandshake: McpHealthProbeRow;
    storage: McpHealthProbeRow;
  };
  rows: McpHealthProbeRow[];
}

export interface McpClientConfig {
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
  envFreeLauncher?: {
    supported: boolean;
    mode?: string;
    reason?: string;
    launcherPath?: string;
    systemNodePath?: string;
    systemNodeVersion?: string;
  };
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

export function isClientConfigured(client: DetectedMcpClientInfo): boolean {
  if (typeof client.configured === 'boolean') return client.configured;
  return client.status !== 'not-configured' && client.health !== 'not-configured';
}

export function formatMcpIpcError(error: unknown, l: ReaderPreferencesLocalizer): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/Unsupported Electron command/i.test(message)) {
    return l(
      '当前后端尚未启用该 MCP 通道，请升级应用或重启后重试。',
      'This MCP IPC channel is not enabled in the current backend build. Update or restart the app.',
    );
  }
  if (/CONFIG_CONFLICT/i.test(message)) {
    return l(
      '目标配置文件在预览后被外部修改，已拒绝覆盖。请点击“预览变更”刷新后再写入。',
      'Target configuration changed externally since preview. Refresh the preview before applying.',
    );
  }
  return message;
}

export function statusPillClass(
  tone: 'healthy' | 'warning' | 'error' | 'neutral' | 'info' | 'accent',
): string {
  if (tone === 'error') {
    return 'border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] text-[var(--pq-danger)]';
  }
  if (tone === 'warning') {
    return 'border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]';
  }
  if (tone === 'healthy') {
    return 'border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]';
  }
  if (tone === 'info') {
    return 'border-[color-mix(in_srgb,var(--pq-info)_28%,transparent)] bg-[var(--pq-info-bg)] text-[var(--pq-info)]';
  }
  if (tone === 'accent') {
    return 'border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] text-[var(--pq-accent)]';
  }
  return 'border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]';
}

export function syncItemBadgeClass(status: AtomicSyncResultItem['status']): string {
  if (status === 'failed') return statusPillClass('error');
  if (status === 'updated') return statusPillClass('healthy');
  return statusPillClass('neutral');
}
