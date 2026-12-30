import { Button } from '../../ui/button';
import { Download, ExternalLink, RefreshCw, RotateCcw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { invoke } from '../../platform/electron/core';
import {
  checkForAppUpdate,
  downloadAppUpdate,
  getAppUpdateStatus,
  installAppUpdate,
  openAppUpdateReleasePage,
  type AppUpdateStatus,
} from '../../services/appUpdate';
import { SettingsField } from './settingsPrimitives';
import type { ReaderPreferencesLocalizer } from './settingsTypes';

export const LAST_SEEN_APP_VERSION_KEY = 'paperquay:updates:last-seen-app-version';

interface McpUpgradeSyncProbe {
  detectedClients?: Array<{ label: string; needsSync?: boolean }>;
  skillsStatus?: {
    anyNeedsSync?: boolean;
    targets?: Array<{ targetDir: string; needsSync?: boolean }>;
  };
}

interface VersionTransitionNotice {
  previousVersion: string;
  currentVersion: string;
  detectedClientCount: number;
  outdatedSkillTargetCount: number;
}

function readLastSeenAppVersion(): string {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return '';
    return String(window.localStorage.getItem(LAST_SEEN_APP_VERSION_KEY) ?? '').trim();
  } catch {
    return '';
  }
}

function writeLastSeenAppVersion(version: string): void {
  if (!version) return;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(LAST_SEEN_APP_VERSION_KEY, version);
    }
  } catch {
    // Ignore storage quota / sandbox write errors.
  }
}

function formatDate(value: string): string {
  if (!value) {
    return '';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return '';
  }

  return date.toLocaleString();
}

function formatPercent(value: number): string {
  return `${Math.max(0, Math.min(100, value)).toFixed(0)}%`;
}

function updateSupportText(status: AppUpdateStatus | null, l: ReaderPreferencesLocalizer): string {
  if (!status) {
    return l('正在读取更新状态', 'Reading update status');
  }

  if (status.autoUpdateSupported) {
    return l('Windows 安装包自动更新', 'Windows installer automatic updates');
  }

  if (status.autoUpdateUnsupportedReason === 'self-build-only') {
    return l('当前平台请自行从源码构建，作者不提供维护和测试', 'Build this platform from source; the author does not maintain or test it');
  }

  if (status.autoUpdateUnsupportedReason === 'development') {
    return l('开发环境仅检查 GitHub 最新版本', 'Development mode checks the latest GitHub version only');
  }

  return l('当前平台需要手动下载新版', 'This platform requires manual downloads');
}

function updateHeadline(status: AppUpdateStatus | null, l: ReaderPreferencesLocalizer): string {
  if (!status) {
    return l('尚未检查更新', 'No update check yet');
  }

  if (status.error) {
    return l('更新检查失败', 'Update check failed');
  }

  if (status.downloaded) {
    return l('新版已下载完成', 'Update downloaded');
  }

  if (status.downloading) {
    return l('正在下载新版', 'Downloading update');
  }

  if (status.hasUpdate) {
    return l(`发现新版本 ${status.latestVersion}`, `Version ${status.latestVersion} is available`);
  }

  if (status.latestVersion) {
    return l('已是最新版本', 'You are up to date');
  }

  return l('尚未检查更新', 'No update check yet');
}

export function UpdateSettingsSection({
  active,
  l,
  onOpenMcpSettings,
}: {
  active: boolean;
  l: ReaderPreferencesLocalizer;
  onOpenMcpSettings?: () => void;
}) {
  const [status, setStatus] = useState<AppUpdateStatus | null>(null);
  const [working, setWorking] = useState<'checking' | 'downloading' | 'installing' | ''>('');
  const [message, setMessage] = useState('');
  const [upgradeNotice, setUpgradeNotice] = useState<VersionTransitionNotice | null>(null);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await getAppUpdateStatus());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }

    void refreshStatus();
  }, [active, refreshStatus]);

  useEffect(() => {
    const currentVersion = status?.currentVersion?.trim() ?? '';
    if (!active || !currentVersion) return undefined;

    const previousVersion = readLastSeenAppVersion();
    if (!previousVersion) {
      writeLastSeenAppVersion(currentVersion);
      return undefined;
    }
    if (previousVersion === currentVersion) {
      return undefined;
    }

    let cancelled = false;
    void invoke<McpUpgradeSyncProbe>('mcp_get_client_config')
      .then((probe) => {
        if (cancelled) return;
        const detectedClientCount = probe?.detectedClients?.length ?? 0;
        const outdatedSkillTargetCount = (probe?.skillsStatus?.targets ?? [])
          .filter((item) => item.needsSync)
          .length;
        const hasOutdatedSkills = Boolean(probe?.skillsStatus?.anyNeedsSync) || outdatedSkillTargetCount > 0;

        if (detectedClientCount > 0 || hasOutdatedSkills) {
          setUpgradeNotice({
            previousVersion,
            currentVersion,
            detectedClientCount,
            outdatedSkillTargetCount,
          });
        } else {
          writeLastSeenAppVersion(currentVersion);
          setUpgradeNotice(null);
        }
      })
      .catch(() => {
        // Ignore probe failures so update section remains responsive.
      });

    return () => {
      cancelled = true;
    };
  }, [active, status?.currentVersion]);

  const visibleAssets = useMemo(
    () => (status?.assets ?? []).filter((asset) =>
      /\.(exe|msi|appimage|deb|dmg|zip|tar\.gz)$/i.test(asset.name),
    ),
    [status?.assets],
  );

  if (!active) {
    return null;
  }

  const checking = working === 'checking' || Boolean(status?.checking);
  const downloading = working === 'downloading' || Boolean(status?.downloading);
  const installing = working === 'installing' || Boolean(status?.installing);
  const progress = status?.downloadProgress?.percent ?? 0;

  const handleDismissUpgradeNotice = () => {
    if (upgradeNotice?.currentVersion) {
      writeLastSeenAppVersion(upgradeNotice.currentVersion);
    }
    setUpgradeNotice(null);
  };

  const handleCheck = async () => {
    setWorking('checking');
    setMessage(l('正在检查更新...', 'Checking for updates...'));

    try {
      const nextStatus = await checkForAppUpdate();
      setStatus(nextStatus);
      setMessage(
        nextStatus.hasUpdate
          ? l(`发现新版本 ${nextStatus.latestVersion}`, `Version ${nextStatus.latestVersion} is available`)
          : l('当前已经是最新版本。', 'PaperQuay is already up to date.'),
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setWorking('');
    }
  };

  const handleDownload = async () => {
    setWorking('downloading');
    setMessage(l('正在下载更新...', 'Downloading update...'));
    setStatus((current) => current ? { ...current, downloading: true } : current);

    const pollId = window.setInterval(() => {
      void getAppUpdateStatus().then(setStatus).catch(() => undefined);
    }, 900);

    try {
      const nextStatus = await downloadAppUpdate();
      setStatus(nextStatus);
      setMessage(l('更新已下载，重启后安装。', 'Update downloaded. Restart to install it.'));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      await refreshStatus();
    } finally {
      window.clearInterval(pollId);
      setWorking('');
    }
  };

  const handleInstall = async () => {
    setWorking('installing');
    setMessage(l('正在重启并安装更新...', 'Restarting to install the update...'));

    try {
      setStatus(await installAppUpdate());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      setWorking('');
    }
  };

  const handleOpenRelease = async () => {
    try {
      setStatus(await openAppUpdateReleasePage());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <SettingsField
      label={l('软件更新', 'Software Updates')}
      description={l(
        '提供经过测试的 Windows x64 安装包。其他平台可从源码构建。',
        'Tested installers are available for Windows x64. Other platforms can be built from source.',
      )}
    >
      <div className="space-y-3.5">
        {upgradeNotice ? (
          <div
            role="status"
            className="space-y-2 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] px-3.5 py-3 text-xs leading-5 text-[var(--pq-warning)]"
          >
            <div className="font-semibold">
              {l(
                `PaperQuay 已从 v${upgradeNotice.previousVersion} 升级到 v${upgradeNotice.currentVersion}`,
                `PaperQuay updated from v${upgradeNotice.previousVersion} to v${upgradeNotice.currentVersion}`,
              )}
            </div>
            <div>
              {l(
                `检测到 ${upgradeNotice.detectedClientCount} 个外部 MCP 客户端${upgradeNotice.outdatedSkillTargetCount > 0 ? `以及 ${upgradeNotice.outdatedSkillTargetCount} 处旧版 Skills 目录` : ''}。建议前往左侧「MCP 服务」设置页一键同步配置与内置 Skills（写前自动留 .bak），随后重连外部客户端以启用新版工具。`,
                `Detected ${upgradeNotice.detectedClientCount} external MCP client(s)${upgradeNotice.outdatedSkillTargetCount > 0 ? ` and ${upgradeNotice.outdatedSkillTargetCount} outdated Skills target(s)` : ''}. Open the "MCP Service" settings section to one-click sync configs and bundled skills (with .bak backups), then reconnect your external clients.`,
              )}
            </div>
            <div className="flex flex-wrap gap-2 pt-0.5">
              {onOpenMcpSettings ? (
                <Button size="sm" variant="primary" onClick={onOpenMcpSettings}>
                  {l('前往 MCP 设置页', 'Open MCP Settings')}
                </Button>
              ) : null}
              <Button size="sm" onClick={handleDismissUpgradeNotice}>
                {l('知道了', 'Dismiss')}
              </Button>
            </div>
          </div>
        ) : null}

        <div className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="text-[13px] font-semibold text-[var(--pq-text)]">
                {updateHeadline(status, l)}
              </div>
              <div className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
                {updateSupportText(status, l)}
              </div>
            </div>
            <div className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pq-text-muted)]">
              {status?.packaged
                ? l('已打包版本', 'Packaged build')
                : l('开发环境', 'Development')}
            </div>
          </div>

          <div className="grid gap-2.5 border-y border-[var(--pq-border-soft)] py-2 md:grid-cols-3">
            <div className="min-w-0 py-1">
              <div className="text-[11px] font-medium text-[var(--pq-text-faint)]">
                {l('当前版本', 'Current')}
              </div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--pq-text)]">
                {status?.currentVersion || '-'}
              </div>
            </div>
            <div className="min-w-0 py-1">
              <div className="text-[11px] font-medium text-[var(--pq-text-faint)]">
                {l('最新版本', 'Latest')}
              </div>
              <div className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--pq-text)]">
                {status?.latestVersion || l('未检查', 'Not checked')}
              </div>
            </div>
            <div className="min-w-0 py-1">
              <div className="text-[11px] font-medium text-[var(--pq-text-faint)]">
                {l('发布时间', 'Released')}
              </div>
              <div className="mt-0.5 text-[13px] font-semibold text-[var(--pq-text)]">
                {formatDate(status?.releaseDate ?? '') || '-'}
              </div>
            </div>
          </div>
        </div>

        {downloading ? (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-xs font-medium text-[var(--pq-accent)]">
              <span>{l('下载进度', 'Download Progress')}</span>
              <span className="font-mono">{formatPercent(progress)}</span>
            </div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-[var(--pq-surface-1)]">
              <div
                className="h-full rounded-full bg-[var(--pq-accent)] transition-all duration-300"
                style={{ width: formatPercent(progress) }}
              />
            </div>
          </div>
        ) : null}

        {message || status?.error ? (
          <div
            role="status"
            className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 text-xs leading-5 text-[var(--pq-text-muted)]"
          >
            {status?.error || message}
          </div>
        ) : null}

        <div className="flex flex-wrap gap-2">
          <Button
            onClick={handleCheck}
            disabled={checking || downloading || installing}
            variant="primary"
          >
            <RefreshCw
              className={checking ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'}
              strokeWidth={1.8}
            />
            {checking ? l('检查中...', 'Checking...') : l('检查更新', 'Check for Updates')}
          </Button>
          <Button
            onClick={handleDownload}
            disabled={!status?.canDownload || checking || downloading || installing}
          >
            <Download className="h-3.5 w-3.5" strokeWidth={1.8} />
            {downloading ? l('下载中...', 'Downloading...') : l('下载更新', 'Download Update')}
          </Button>
          <button
            type="button"
            onClick={handleInstall}
            disabled={!status?.canInstall || checking || downloading || installing}
            className="inline-flex items-center justify-center gap-1.5 rounded-[var(--pq-radius-sm)] border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] px-3.5 py-2 text-xs font-semibold text-[var(--pq-success)] transition hover:border-[var(--pq-success)] disabled:opacity-55"
          >
            <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.8} />
            {installing ? l('重启中...', 'Restarting...') : l('重启安装', 'Restart and Install')}
          </button>
          <Button
            onClick={handleOpenRelease}
            disabled={installing}
          >
            <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.8} />
            {l('打开下载页', 'Open Downloads')}
          </Button>
        </div>

        {visibleAssets.length > 0 ? (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-3">
            <div className="mb-1.5 text-[11px] font-semibold tracking-[0.04em] text-[var(--pq-text-faint)]">
              {l('发布资产', 'Release Assets')}
            </div>
            <div className="space-y-0.5">
              {visibleAssets.slice(0, 6).map((asset) => (
                <button
                  key={asset.url}
                  type="button"
                  disabled={installing}
                  onClick={handleOpenRelease}
                  className="block w-full truncate rounded-[var(--pq-radius-sm)] px-2 py-1.5 text-left font-mono text-xs text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-surface-1)] hover:text-[var(--pq-text)]"
                >
                  {asset.name} · {l('前往发布页', 'Open release page')}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </SettingsField>
  );
}
