import { Activity, RefreshCw } from 'lucide-react';

import { Button } from '../../../ui/button';
import type { ReaderPreferencesLocalizer } from '../settingsTypes';
import {
  isClientConfigured,
  statusPillClass,
  type DetectedMcpClientInfo,
  type McpClientConfig,
  type McpHealthProbeReport,
  type McpHealthProbeRow,
} from './types';

function probeRowLabel(id: McpHealthProbeRow['id'], l: ReaderPreferencesLocalizer): string {
  if (id === 'env') return l('环境与 Node', 'Environment & Node');
  if (id === 'mcpHandshake') return l('MCP 握手', 'MCP Handshake');
  return l('数据库与向量扩展', 'SQLite & sqlite-vec');
}

function probeStatusTone(status: McpHealthProbeRow['status']): 'healthy' | 'warning' | 'error' {
  if (status === 'pass') return 'healthy';
  if (status === 'warn') return 'warning';
  return 'error';
}

function probeStatusLabel(status: McpHealthProbeRow['status'], l: ReaderPreferencesLocalizer): string {
  if (status === 'pass') return l('通过', 'Pass');
  if (status === 'warn') return l('警告', 'Warning');
  return l('失败', 'Failed');
}

export function AgentHealthStrip({
  config,
  loading,
  probing,
  probeReport,
  probeError,
  onRefresh,
  onRunProbe,
  l,
}: {
  config: McpClientConfig | null;
  loading: boolean;
  probing: boolean;
  probeReport: McpHealthProbeReport | null;
  probeError: string;
  onRefresh: () => void;
  onRunProbe: () => void;
  l: ReaderPreferencesLocalizer;
}) {
  const bundleProblems = config?.bundleProblems ?? [];
  const bundleHealthy = Boolean(config?.entryExists) && bundleProblems.length === 0;
  const cliStatus = config?.cliStatus;
  const cliShadowers = cliStatus?.shadowers ?? [];
  const cliIssues = cliStatus?.issues ?? [];
  const cliHasErrors = cliShadowers.length > 0 || cliIssues.some((item) => item.severity === 'error');
  const cliTone: 'healthy' | 'warning' | 'error' = !cliStatus?.available
    ? 'warning'
    : cliHasErrors
      ? 'error'
      : cliIssues.length > 0 || cliStatus.healthy === false
        ? 'warning'
        : 'healthy';

  const allClients: DetectedMcpClientInfo[] = config?.detectedClients ?? [];
  const configuredClients = allClients.filter(isClientConfigured);
  const unconfiguredCount = allClients.length - configuredClients.length;
  const syncedClients = configuredClients.filter(
    (item) => item.health === 'healthy' || item.health === 'info',
  ).length;
  const clientTone: 'healthy' | 'warning' | 'error' | 'neutral' = configuredClients.length === 0
    ? 'neutral'
    : configuredClients.some((item) => item.health === 'error')
      ? 'error'
      : syncedClients === configuredClients.length
        ? 'healthy'
        : 'warning';

  const skillTargets = config?.skillsStatus?.targets ?? [];
  const syncedSkills = skillTargets.filter(
    (item) => Boolean(item.contentInSync ?? item.inSync ?? item.strictInSync),
  ).length;
  const skillTone: 'healthy' | 'warning' | 'neutral' = skillTargets.length === 0
    ? 'neutral'
    : syncedSkills === skillTargets.length
      ? 'healthy'
      : 'warning';

  return (
    <section
      aria-label={l('Agent 集成健康总览', 'Agent Integration health overview')}
      className="rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] shadow-[var(--pq-shadow-soft)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusPillClass(
              !config ? 'neutral' : bundleHealthy ? 'healthy' : 'error',
            )}`}
          >
            <span>{l('MCP 包', 'MCP Bundle')}</span>
            <span className="font-mono">
              {!config
                ? '…'
                : config.bundleVersion
                  ? `v${config.bundleVersion}${typeof config.toolCount === 'number' ? ` · ${config.toolCount}` : ''}`
                  : bundleHealthy
                    ? l('正常', 'OK')
                    : l('异常', 'Error')}
            </span>
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusPillClass(
              !config ? 'neutral' : cliTone,
            )}`}
          >
            <span>pq CLI</span>
            <span>
              {!config
                ? '…'
                : !cliStatus?.available
                  ? l('未安装', 'Missing')
                  : cliHasErrors
                    ? l('PATH 冲突', 'Conflict')
                    : cliTone === 'warning'
                      ? l('待配置', 'Setup')
                      : l('已就绪', 'Ready')}
            </span>
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusPillClass(
              !config ? 'neutral' : clientTone,
            )}`}
          >
            <span>{l('客户端', 'Clients')}</span>
            <span className="font-mono">
              {!config
                ? '…'
                : `${syncedClients}/${configuredClients.length}${
                  unconfiguredCount > 0 ? l(` (+${unconfiguredCount} 未接入)`, ` (+${unconfiguredCount} available)`) : ''
                }`}
            </span>
          </span>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${statusPillClass(
              !config ? 'neutral' : skillTone,
            )}`}
          >
            <span>Skills</span>
            <span className="font-mono">
              {!config ? '…' : `${syncedSkills}/${skillTargets.length}`}
            </span>
          </span>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw
              className={loading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'}
              strokeWidth={1.8}
            />
            {loading ? l('巡检中...', 'Checking...') : l('重新巡检', 'Refresh')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            onClick={onRunProbe}
            disabled={probing}
          >
            <Activity
              className={probing ? 'h-3.5 w-3.5 animate-pulse' : 'h-3.5 w-3.5'}
              strokeWidth={1.8}
            />
            {probing ? l('自检中...', 'Probing...') : l('连接自检', 'Self-Test')}
          </Button>
        </div>
      </div>

      {bundleProblems.length > 0 ? (
        <div className="border-t border-[var(--pq-border-soft)] px-4 py-2.5">
          <div className="text-[11px] font-medium text-[var(--pq-danger)]">
            {l('打包 MCP 完整性异常：', 'Packaged MCP bundle issues:')}
          </div>
          <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[var(--pq-danger)]">
            {bundleProblems.slice(0, 4).map((problem) => (
              <li key={problem} className="break-words">{problem}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {probeError ? (
        <div
          role="alert"
          className="border-t border-[var(--pq-border-soft)] px-4 py-2.5 text-xs text-[var(--pq-danger)]"
        >
          {probeError}
        </div>
      ) : null}

      {probeReport ? (
        <div
          role="status"
          aria-label={l('分层连接自检结果', 'Layered connection self-test results')}
          className="border-t border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-4 py-3"
        >
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-[var(--pq-text)]">
              {l('分层实时自检', 'Layered Live Self-Test')}
            </span>
            <span className="font-mono text-[11px] text-[var(--pq-text-faint)]">
              {l(`总耗时 ${probeReport.totalDurationMs} ms`, `Total ${probeReport.totalDurationMs} ms`)}
            </span>
          </div>
          <div className="space-y-1.5">
            {probeReport.rows.map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-start justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-[var(--pq-text)]">
                      {probeRowLabel(row.id, l)}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--pq-text-muted)]">
                      {row.summary}
                    </span>
                  </div>
                  {row.detail ? (
                    <div className="mt-0.5 break-all text-[11px] leading-4 text-[var(--pq-text-faint)]">
                      {row.detail}
                    </div>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="font-mono text-[11px] text-[var(--pq-text-faint)]">
                    {row.durationMs} ms
                  </span>
                  <span
                    className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(
                      probeStatusTone(row.status),
                    )}`}
                  >
                    {probeStatusLabel(row.status, l)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
