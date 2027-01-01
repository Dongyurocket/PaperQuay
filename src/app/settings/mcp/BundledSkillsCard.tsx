import type { ReactNode } from 'react';

import { Button } from '../../../ui/button';
import { SettingsGroup, SettingsRow } from '../settingsPrimitives';
import type { ReaderPreferencesLocalizer } from '../settingsTypes';
import {
  statusPillClass,
  syncItemBadgeClass,
  type AtomicSyncReport,
  type McpSkillsStatus,
} from './types';

export function BundledSkillsCard({
  skillsStatus,
  selectedSkillDirs,
  onToggleSkillDir,
  syncingSkills,
  skillsSyncReport,
  skillsSyncError,
  onSyncSelectedSkills,
  onAddCustomDir,
  onRemoveCustomDir,
  runtimeDetailsNode,
  l,
}: {
  skillsStatus: McpSkillsStatus | undefined;
  selectedSkillDirs: string[];
  onToggleSkillDir: (targetDir: string) => void;
  syncingSkills: boolean;
  skillsSyncReport: AtomicSyncReport | null;
  skillsSyncError: string;
  onSyncSelectedSkills: () => void;
  onAddCustomDir: () => void;
  onRemoveCustomDir: (dir: string) => void;
  runtimeDetailsNode: ReactNode;
  l: ReaderPreferencesLocalizer;
}) {
  const sourceSkills = skillsStatus?.sourceSkillNames ?? [];
  const targets = skillsStatus?.targets ?? [];

  return (
    <SettingsGroup
      title={l('内置科研 Skills 与运行环境', 'Bundled Research Skills & Runtime')}
      description={
        skillsStatus?.sourceExists
          ? l(
            `内置 ${sourceSkills.length} 套 PaperQuay 科研 Skills（v${skillsStatus.version}），按勾选目录原子同步（写前留 .bak）。`,
            `${sourceSkills.length} bundled PaperQuay research skills (v${skillsStatus.version}) ready for atomic per-directory sync (creates .bak).`,
          )
          : l(
            '当前构建未附带内置 Skills 源目录。',
            'No bundled skills source directory was found in this build.',
          )
      }
      action={
        <Button
          size="sm"
          variant="primary"
          disabled={syncingSkills || !skillsStatus?.sourceExists || selectedSkillDirs.length === 0}
          onClick={onSyncSelectedSkills}
        >
          {syncingSkills
            ? l('同步中...', 'Syncing...')
            : l('同步选中目录', 'Sync selected directories')}
        </Button>
      }
    >
      <SettingsRow>
        {targets.length > 0 ? (
          <div className="space-y-2">
            {targets.map((target) => {
              const checked = selectedSkillDirs.includes(target.targetDir);
              return (
                <div
                  key={target.targetDir}
                  className="flex items-start justify-between gap-2.5 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={checked}
                      aria-label={l(`选择 Skills 目录 ${target.targetDir}`, `Select skills directory ${target.targetDir}`)}
                      onChange={() => onToggleSkillDir(target.targetDir)}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-[var(--pq-accent)]"
                    />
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
                  </label>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(
                      target.strictInSync ? 'healthy' : 'warning',
                    )}`}
                  >
                    {target.strictInSync ? l('已同步', 'In sync') : l('待同步', 'Needs sync')}
                  </span>
                  {'source' in target && target.source === 'custom' ? (
                    <Button size="sm" disabled={syncingSkills} onClick={() => onRemoveCustomDir(target.targetDir)}
                      aria-label={l('移除自定义目录 ' + target.targetDir, 'Remove custom directory ' + target.targetDir)}>
                      {l('移除', 'Remove')}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3.5 py-2.5 text-xs text-[var(--pq-text-muted)]">
            {l(
              '未探测到本机 Skills 目标目录（如 ~/.agent-skills-canonical 或 ~/.claude/skills）。',
              'No local skills target directory (such as ~/.agent-skills-canonical or ~/.claude/skills) was detected.',
            )}
          </div>
        )}

        {sourceSkills.length > 0 ? (
          <details className="pt-1">
            <summary className="cursor-pointer text-xs font-medium text-[var(--pq-text-muted)]">
              {l(`查看内置的 ${sourceSkills.length} 套科研 Skills 清单`, `Inspect ${sourceSkills.length} bundled research skills`)}
            </summary>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {sourceSkills.map((skillName) => (
                <span
                  key={skillName}
                  className="rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--pq-text)]"
                >
                  {skillName}
                </span>
              ))}
            </div>
          </details>
        ) : null}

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
      </SettingsRow>

      <SettingsRow>
        <Button size="sm" disabled={syncingSkills} onClick={onAddCustomDir}>
          {l('添加自定义目录', 'Add custom directory')}
        </Button>
      </SettingsRow>
      <SettingsRow>{runtimeDetailsNode}</SettingsRow>
    </SettingsGroup>
  );
}
