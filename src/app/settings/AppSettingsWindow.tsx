import { Archive, ArrowUpRight, RefreshCw, Settings2, Wrench } from 'lucide-react';

import { Dialog } from '../../ui/dialog';
import { emitOpenPreferences } from '../appEvents';
import { pickLocaleText } from '../../features/reader/readerShared';
import { patchAppSettingsAndSync } from './appSettingsCache';
import { BackupTransferSection } from './BackupTransferSection';
import { McpSettingsSection } from './McpSettingsSection';
import {
  SettingsGroup,
  SettingsRow,
  SettingsSectionHeader,
  SettingsSelect,
  SettingsSidebarNav,
} from './settingsPrimitives';
import type { SettingsLocalizer, SettingsSectionDescriptor } from './settingsTypes';
import { UpdateSettingsSection } from './UpdateSettingsSection';
import { useAppSettingsSnapshot } from './useAppSettings';
import { useAppSettingsStore, type AppSettingsSectionKey } from './useAppSettingsStore';

function buildSections(l: SettingsLocalizer): SettingsSectionDescriptor[] {
  return [
    {
      key: 'general',
      group: l('常规', 'General'),
      title: l('通用', 'General'),
      description: l('界面语言与基础应用行为', 'Interface language and basic app behavior'),
      icon: <Settings2 className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'backup',
      group: l('数据与系统', 'Data & System'),
      title: l('备份与迁移', 'Backup & Transfer'),
      description: l(
        '导出加密备份包、迁移数据或回滚到导入前版本',
        'Export encrypted backups, migrate data, or roll back to a previous version',
      ),
      icon: <Archive className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'mcp',
      group: l('数据与系统', 'Data & System'),
      title: l('MCP 服务', 'MCP Service'),
      description: l(
        '安装版知识库服务路径与外部 Agent 配置',
        'Installed knowledge service path and external agent config',
      ),
      icon: <Wrench className="h-4 w-4" strokeWidth={1.8} />,
    },
    {
      key: 'updates',
      group: l('数据与系统', 'Data & System'),
      title: l('软件更新', 'Software Updates'),
      description: l('检查 GitHub 发布版本并安装更新', 'Check GitHub releases and install updates'),
      icon: <RefreshCw className="h-4 w-4" strokeWidth={1.8} />,
    },
  ];
}

/**
 * 应用级设置窗口：只承载与 Reader 无关的通用/备份/MCP/更新设置。
 * 窗口生命周期由 App 持有，Notes 与 Graph 工作区也能打开。
 */
export function AppSettingsWindow() {
  const open = useAppSettingsStore((state) => state.open);
  const activeSection = useAppSettingsStore((state) => state.section);
  const closeSettings = useAppSettingsStore((state) => state.closeSettings);
  const snapshot = useAppSettingsSnapshot();
  const uiLanguage = snapshot?.settings.uiLanguage ?? 'zh-CN';
  const l: SettingsLocalizer = (zh, en) => pickLocaleText(uiLanguage, zh, en);
  const sections = buildSections(l);

  if (!open) {
    return null;
  }

  const setSection = (section: AppSettingsSectionKey) => {
    useAppSettingsStore.setState({ section });
  };

  const changeLanguage = (value: string) => {
    void patchAppSettingsAndSync({ uiLanguage: value === 'en-US' ? 'en-US' : 'zh-CN' });
  };

  const activeSectionMeta = sections.find((section) => section.key === activeSection);

  return (
    <Dialog
      open
      onClose={closeSettings}
      overlay="strong"
      size="xl"
      labelledBy="pq-app-settings-title"
      className="!max-w-[min(1080px,calc(100vw-32px))]"
    >
      <div className="flex h-[min(680px,calc(100vh-32px))] min-h-0 overflow-hidden">
        <aside className="flex min-h-0 w-56 shrink-0 flex-col border-r border-[var(--pq-border)] bg-[var(--pq-sidebar)] px-3 py-4">
          <div className="shrink-0 px-2.5 pb-3">
            <h2 id="pq-app-settings-title" className="text-[15px] font-semibold tracking-tight text-[var(--pq-text)]">
              {l('应用设置', 'App Settings')}
            </h2>
            <p className="mt-0.5 text-xs leading-5 text-[var(--pq-text-muted)]">
              {l('通用、备份、MCP 与更新', 'General, backup, MCP & updates')}
            </p>
          </div>

          <SettingsSidebarNav
            sections={sections}
            activeKey={activeSection}
            onSelect={(key) => setSection(key as AppSettingsSectionKey)}
          />

          <button
            type="button"
            onClick={() => {
              closeSettings();
              emitOpenPreferences();
            }}
            className="mt-3 flex shrink-0 items-center justify-between gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-left text-xs font-medium text-[var(--pq-text-muted)] transition-colors duration-150 hover:border-[var(--pq-border-strong)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
          >
            <span className="min-w-0 truncate">
              {l('阅读、翻译与模型设置', 'Reading, translation & models')}
            </span>
            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
          </button>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col bg-[var(--pq-bg-primary)]">
          <SettingsSectionHeader
            title={activeSectionMeta?.title}
            description={activeSectionMeta?.description}
            closeLabel={l('关闭', 'Close')}
            onClose={closeSettings}
          />

          <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 pb-10">
            <div className="mx-auto max-w-3xl space-y-6">
              {activeSection === 'general' ? (
                <SettingsGroup
                  title={l('界面与语言', 'Interface & Language')}
                  description={l(
                    '影响主界面、工具栏与设置窗口的显示语言。',
                    'Controls display language across workspaces, toolbars, and settings.',
                  )}
                >
                  <SettingsRow
                    layout="inline"
                    htmlFor="pq-app-settings-language"
                    label={l('界面语言', 'Interface language')}
                    description={l(
                      '立即应用到所有工作区；写入主进程设置文档。',
                      'Applies to every workspace and is stored in the main-process settings document.',
                    )}
                    controlClassName="sm:w-48"
                  >
                    <SettingsSelect
                      id="pq-app-settings-language"
                      aria-label={l('界面语言', 'Interface language')}
                      value={uiLanguage}
                      onChange={(event) => changeLanguage(event.target.value)}
                    >
                      <option value="zh-CN">简体中文</option>
                      <option value="en-US">English</option>
                    </SettingsSelect>
                  </SettingsRow>
                </SettingsGroup>
              ) : null}

              <BackupTransferSection active={activeSection === 'backup'} l={l} />
              <McpSettingsSection active={activeSection === 'mcp'} l={l} />
              <UpdateSettingsSection active={activeSection === 'updates'} l={l} />
            </div>
          </div>
        </section>
      </div>
    </Dialog>
  );
}
