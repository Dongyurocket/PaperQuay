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
            `内置 ${sourceSkills.length} 套 PaperQuay 科研 Skills（v${skillsStatus.version}），采用硬链接安全原地同步，备份统一保存在 PaperQuay 数据目录。`,
            `${sourceSkills.length} bundled PaperQuay research skills (v${skillsStatus.version}) ready for hardlink-safe in-place sync (backups stored in PaperQuay data dir).`,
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
              const isContentSynced = Boolean(target.contentInSync ?? target.inSync ?? target.strictInSync);
              const metaDriftCount = target.staleMeta.length + target.missingMeta.length;
              const isMetadataOnlyDrift = Boolean(
                target.metadataOnlyDrift ?? (isContentSynced && !target.strictInSync && metaDriftCount > 0),
              );
              const isSharedCanonical = target.managementKind === 'canonical-shared';
              const hardlinkCount = target.hasHardlinks && (target.maxHardlinkCount ?? 0) > 1
                ? target.maxHardlinkCount ?? 0
                : 0;
              const cliRefCount = target.referencedByLinks?.length ?? 0;
              const sharedBadgePartsZh = ['外部共享主仓'];
              const sharedBadgePartsEn = ['Shared canonical'];
              if (hardlinkCount > 1) {
                sharedBadgePartsZh.push(`${hardlinkCount} 处硬链接`);
                sharedBadgePartsEn.push(`${hardlinkCount} hardlinks`);
              }
              if (cliRefCount > 0) {
                sharedBadgePartsZh.push(`${cliRefCount} 个 CLI 软链引用`);
                sharedBadgePartsEn.push(`${cliRefCount} CLI symlinks`);
              }
              const statusTone = isContentSynced
                ? (isMetadataOnlyDrift ? 'info' : 'healthy')
                : 'warning';
              const statusLabel = isContentSynced
                ? (isMetadataOnlyDrift
                  ? l('内容已同步 · 元数据可刷新', 'Content synced · Version info')
                  : l('已同步', 'In sync'))
                : l('待同步', 'Needs sync');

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
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="break-all font-mono text-[11px] text-[var(--pq-text)]">{target.targetDir}</span>
                        {isSharedCanonical ? (
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass('info')}`}
                          >
                            {l(sharedBadgePartsZh.join(' · '), sharedBadgePartsEn.join(' · '))}
                          </span>
                        ) : null}
                      </div>
                      {isSharedCanonical ? (
                        <div className="mt-0.5 text-[11px] text-[var(--pq-text-faint)]">
                          {l(
                            '默认不勾选；同步采用硬链接原地更新，备份存至 PaperQuay 数据目录，绝不写入 Skills 目录。',
                            'Unchecked by default; sync updates files in place preserving hardlinks and stores backups in PaperQuay data dir.',
                          )}
                        </div>
                      ) : null}
                      {!isContentSynced ? (
                        <div className="mt-0.5 text-[11px] text-[var(--pq-text-muted)]">
                          {l(
                            `缺失 ${target.missing.length} · 内容差异 ${target.changed.length} · 版本过期 ${metaDriftCount} · 多余 ${target.orphaned.length}`,
                            `Missing ${target.missing.length} · Changed ${target.changed.length} · Version drift ${metaDriftCount} · Orphaned ${target.orphaned.length}`,
                          )}
                        </div>
                      ) : isMetadataOnlyDrift ? (
                        <div className="mt-0.5 text-[11px] text-[var(--pq-text-muted)]">
                          {l(
                            `内容已是最新（${metaDriftCount} 项元数据版本待刷新，可按需勾选刷新）。`,
                            `Content is up to date (${metaDriftCount} metadata version marker(s) can be refreshed on demand).`,
                          )}
                        </div>
                      ) : null}
                    </div>
                  </label>
                  <span
                    className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(statusTone)}`}
                  >
                    {statusLabel}
                  </span>
                  {target.source === 'custom' ? (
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
                <div key={result.target} className="space-y-0.5 text-[11px]">
                  <div className="flex flex-wrap items-start justify-between gap-2">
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
                  {(result.newFilesCreatedInHardlinkedTarget?.length || result.removedFilesInHardlinkedTarget?.length) ? (
                    <div className="text-[11px] text-[var(--pq-text-muted)]">
                      {l(
                        `硬链接主仓存在文件结构变化（新增 ${result.newFilesCreatedInHardlinkedTarget?.length ?? 0}，移除 ${result.removedFilesInHardlinkedTarget?.length ?? 0}），请运行外部工作区分发工具对齐文件集合。`,
                        `Structural file changes occurred in this hardlinked canonical target (${result.newFilesCreatedInHardlinkedTarget?.length ?? 0} added, ${result.removedFilesInHardlinkedTarget?.length ?? 0} removed). Run your workspace linker to align file entries.`,
                      )}
                    </div>
                  ) : null}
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
