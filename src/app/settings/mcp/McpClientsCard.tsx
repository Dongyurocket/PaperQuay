import { Button } from '../../../ui/button';
import { SettingsGroup, SettingsRow, SettingsSelect } from '../settingsPrimitives';
import type { ReaderPreferencesLocalizer } from '../settingsTypes';
import {
  isClientConfigured,
  statusPillClass,
  syncItemBadgeClass,
  type AtomicSyncReport,
  type DetectedMcpClientInfo,
  type McpClientSyncPreviewItem,
  type McpClientSyncPreviewReport,
  type McpSnippetClient,
} from './types';

function previewActionLabel(
  action: McpClientSyncPreviewItem['action'],
  l: ReaderPreferencesLocalizer,
): string {
  if (action === 'create') return l('新建配置', 'Create');
  if (action === 'insert') return l('首次接入', 'Insert');
  if (action === 'update') return l('更新配置', 'Update');
  if (action === 'error') return l('错误', 'Error');
  return l('已是最新', 'Up to date');
}

function previewActionTone(
  action: McpClientSyncPreviewItem['action'],
): 'healthy' | 'warning' | 'error' | 'info' | 'neutral' {
  if (action === 'error') return 'error';
  if (action === 'create' || action === 'insert') return 'info';
  if (action === 'update') return 'warning';
  return 'neutral';
}

export function McpClientsCard({
  detectedClients,
  selectedClientPaths,
  onToggleClient,
  previewing,
  previewReport,
  previewError,
  onPreviewSelected,
  syncing,
  syncReport,
  syncError,
  onSyncSelected,
  dataDir,
  snippetClient,
  onSnippetClientChange,
  snippet,
  copied,
  copyError,
  onCopySnippet,
  l,
}: {
  detectedClients: DetectedMcpClientInfo[];
  selectedClientPaths: string[];
  onToggleClient: (configPath: string) => void;
  previewing: boolean;
  previewReport: McpClientSyncPreviewReport | null;
  previewError: string;
  onPreviewSelected: () => void;
  syncing: boolean;
  syncReport: AtomicSyncReport | null;
  syncError: string;
  onSyncSelected: () => void;
  dataDir: string;
  snippetClient: McpSnippetClient;
  onSnippetClientChange: (client: McpSnippetClient) => void;
  snippet: string;
  copied: boolean;
  copyError: string;
  onCopySnippet: () => void;
  l: ReaderPreferencesLocalizer;
}) {
  const configuredClients = detectedClients.filter(isClientConfigured);
  const unconfiguredClients = detectedClients.filter((item) => !isClientConfigured(item));

  const renderClientRow = (item: DetectedMcpClientInfo) => {
    const checked = selectedClientPaths.includes(item.configPath);
    const configured = isClientConfigured(item);
    const detailMessages = [...item.issues, ...item.warnings];
    const badgeTone = !configured
      ? 'neutral'
      : item.health === 'healthy'
        ? 'healthy'
        : item.health === 'error'
          ? 'error'
          : 'warning';
    const badgeText = !configured
      ? l('已安装·未接入', 'Installed · Not configured')
      : item.health === 'healthy'
        ? l('已同步', 'Synced')
        : item.health === 'error'
          ? l('异常', 'Error')
          : l('需更新', 'Needs sync');

    return (
      <label
        key={item.id}
        className="flex cursor-pointer items-start gap-2.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs leading-5"
      >
        <input
          type="checkbox"
          checked={checked}
          aria-label={l(`选择客户端 ${item.label}`, `Select client ${item.label}`)}
          onChange={() => onToggleClient(item.configPath)}
          className="mt-1 h-3.5 w-3.5 shrink-0 accent-[var(--pq-accent)]"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-[var(--pq-text)]">{item.label}</span>
            <span
              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(badgeTone)}`}
            >
              {badgeText}
            </span>
            {configured && item.envFree ? (
              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass('info')}`}>
                {l('免环境变量', 'Env-free')}
              </span>
            ) : null}
            {configured && item.hasParallelWrite ? (
              <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass('accent')}`}>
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
          {!configured ? (
            <div className="mt-0.5 text-[11px] text-[var(--pq-text-muted)]">
              {l(
                '检测到客户端目录但尚未写入 paperquay；勾选后可预览并一键接入。',
                'Client directory detected without a paperquay entry. Check it to preview and connect in one click.',
              )}
            </div>
          ) : null}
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
  };

  return (
    <SettingsGroup
      title={l('外部 MCP 客户端接入', 'External MCP Clients')}
      description={l(
        '巡检 Antigravity、Claude Code、Claude Desktop、Codex、Cursor 与 Proma；未接入客户端默认不勾选，写入前可预览差异并自动备份 .bak。',
        'Detects Antigravity, Claude Code, Claude Desktop, Codex, Cursor, and Proma. Unconfigured clients stay unchecked by default; preview diffs and create verified .bak backups before writing.',
      )}
      action={
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={previewing || syncing || selectedClientPaths.length === 0}
            onClick={onPreviewSelected}
          >
            {previewing ? l('生成预览...', 'Previewing...') : l('预览变更', 'Preview changes')}
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={previewing || syncing || selectedClientPaths.length === 0}
            onClick={onSyncSelected}
          >
            {syncing
              ? l('写入中...', 'Applying...')
              : l('一键写入/更新选中项（写前留 .bak）', 'Apply to selected (creates .bak)')}
          </Button>
        </div>
      }
    >
      <SettingsRow>
        {detectedClients.length === 0 ? (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 text-xs text-[var(--pq-text-muted)]">
            {l(
              '暂未在本机探测到外部 Agent 客户端配置目录，可展开下方“手动配置片段”手动接入。',
              'No external agent client configuration directory was detected on this machine. Expand "Manual config snippets" below for manual setup.',
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {configuredClients.length > 0 ? (
              <div className="space-y-2">
                <div className="text-[11px] font-semibold tracking-[0.02em] text-[var(--pq-text-faint)]">
                  {l(`已接入客户端（${configuredClients.length}）`, `Configured clients (${configuredClients.length})`)}
                </div>
                {configuredClients.map(renderClientRow)}
              </div>
            ) : null}

            {unconfiguredClients.length > 0 ? (
              <div className="space-y-2">
                <div className="text-[11px] font-semibold tracking-[0.02em] text-[var(--pq-text-faint)]">
                  {l(
                    `已安装 · 未接入（${unconfiguredClients.length}，默认不勾选）`,
                    `Installed · Not configured (${unconfiguredClients.length}, unchecked by default)`,
                  )}
                </div>
                {unconfiguredClients.map(renderClientRow)}
              </div>
            ) : null}
          </div>
        )}

        {previewError ? (
          <div role="alert" className="text-xs text-[var(--pq-danger)]">{previewError}</div>
        ) : null}

        {previewReport && previewReport.items.length > 0 ? (
          <div
            role="region"
            aria-label={l('客户端配置变更预览', 'Client configuration diff preview')}
            className="space-y-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[var(--pq-text)]">
                {l(
                  `变更预览（${previewReport.items.length} 项，已锁定文件指纹防并发覆盖）`,
                  `Change preview (${previewReport.items.length} item(s), file fingerprints locked against external edits)`,
                )}
              </span>
            </div>
            <div className="space-y-2">
              {previewReport.items.map((item) => (
                <div
                  key={`${item.id}:${item.configPath}`}
                  className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-2.5"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-[var(--pq-text)]">{item.label}</span>
                      <div className="break-all font-mono text-[11px] text-[var(--pq-text-faint)]">
                        {item.configPath}
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(
                        previewActionTone(item.action),
                      )}`}
                    >
                      {previewActionLabel(item.action, l)}
                    </span>
                  </div>
                  {item.error ? (
                    <div className="mt-1.5 text-[11px] text-[var(--pq-danger)]">{item.error}</div>
                  ) : item.action === 'up-to-date' ? (
                    <div className="mt-1 text-[11px] text-[var(--pq-text-muted)]">
                      {l('当前配置已与目标策略一致，无需修改。', 'Configuration already matches the target policy.')}
                    </div>
                  ) : (
                    <div className="mt-2 grid gap-2 md:grid-cols-2">
                      <div className="min-w-0">
                        <div className="mb-1 text-[11px] font-medium text-[var(--pq-text-faint)]">
                          {l('修改前', 'Before')}
                        </div>
                        <pre className="max-h-40 overflow-auto rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] p-2 font-mono text-[11px] leading-4 text-[var(--pq-text-muted)]">
                          {item.beforeSnippet || l('（无现有 paperquay 条目）', '(no existing paperquay entry)')}
                        </pre>
                      </div>
                      <div className="min-w-0">
                        <div className="mb-1 text-[11px] font-medium text-[var(--pq-text-faint)]">
                          {l('修改后', 'After')}
                        </div>
                        <pre className="max-h-40 overflow-auto rounded-[var(--pq-radius-sm)] border border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] p-2 font-mono text-[11px] leading-4 text-[var(--pq-text)]">
                          {item.afterSnippet}
                        </pre>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ) : null}

        {syncError ? (
          <div role="alert" className="text-xs text-[var(--pq-danger)]">{syncError}</div>
        ) : null}

        {syncReport ? (
          <div
            role="status"
            className="space-y-1.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2.5 text-xs"
          >
            <div className="font-medium text-[var(--pq-text)]">
              {l(
                `客户端同步完成：更新 ${syncReport.updatedCount}、已是最新 ${syncReport.skippedCount}、失败 ${syncReport.failedCount}`,
                `Client sync finished: ${syncReport.updatedCount} updated, ${syncReport.skippedCount} up to date, ${syncReport.failedCount} failed`,
              )}
            </div>
            <div className="space-y-1">
              {syncReport.results.map((result) => (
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
      </SettingsRow>

      <SettingsRow>
        <details>
          <summary className="cursor-pointer text-xs font-medium text-[var(--pq-text)]">
            {l('手动配置片段（Proma / JSON mcpServers / Codex TOML）', 'Manual config snippets (Proma / JSON mcpServers / Codex TOML)')}
          </summary>
          <div className="mt-2.5 space-y-2.5">
            <div className="text-[11px] leading-5 text-[var(--pq-text-faint)]">
              {l(
                `片段已带上当前数据目录 ${dataDir || '（读取后显示）'}。外部 Agent 若要改用其他目录，替换 args 里的 --data-dir 值。`,
                `The snippet includes the current data directory ${dataDir || '(shown after load)'}. Replace the --data-dir value if an external agent should use another directory.`,
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor="pq-mcp-client-select" className="sr-only">
                {l('MCP 客户端', 'MCP client')}
              </label>
              <SettingsSelect
                id="pq-mcp-client-select"
                aria-label={l('MCP 客户端', 'MCP client')}
                value={snippetClient}
                onChange={(event) => onSnippetClientChange(event.target.value as McpSnippetClient)}
                className="max-w-xs"
              >
                <option value="proma">Proma</option>
                <option value="claude">Claude / Cursor / Antigravity (mcpServers)</option>
                <option value="codex">Codex (TOML)</option>
              </SettingsSelect>
              <Button
                size="sm"
                onClick={onCopySnippet}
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
              className="pq-input h-52 w-full px-3 py-2 font-mono text-xs leading-5 text-[var(--pq-text-muted)]"
            />
          </div>
        </details>
      </SettingsRow>
    </SettingsGroup>
  );
}
