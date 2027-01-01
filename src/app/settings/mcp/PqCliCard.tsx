import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

import { Button } from '../../../ui/button';
import { SettingsGroup, SettingsRow } from '../settingsPrimitives';
import type { ReaderPreferencesLocalizer } from '../settingsTypes';
import { statusPillClass, type McpCliStatus } from './types';

const VERIFY_COMMANDS = [
  { id: 'version', command: 'pq --version' },
  { id: 'doctor', command: 'pq doctor env --json' },
  { id: 'repl', command: 'pq repl' },
] as const;

export function PqCliCard({
  cliStatus,
  updatingCliPath,
  cliPathNotice,
  cliPathError,
  onUpdateCliPath,
  l,
}: {
  cliStatus: McpCliStatus | undefined;
  updatingCliPath: boolean;
  cliPathNotice: string;
  cliPathError: string;
  onUpdateCliPath: (action: 'add' | 'remove' | 'fix-shims') => void;
  l: ReaderPreferencesLocalizer;
}) {
  const [copiedCommandId, setCopiedCommandId] = useState<string>('');
  const [copyFailed, setCopyFailed] = useState(false);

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
  const cliUserPathRegistered = Boolean(cliStatus?.userPathRegistered);
  const cliUserPathSupported = cliStatus?.userPathSupported !== false;

  async function handleCopyCommand(id: string, command: string) {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCommandId(id);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <SettingsGroup
      title={l('pq 命令行与 PATH', 'pq CLI & PATH')}
      description={l(
        '管理当前用户 PATH 注册、双垫片（pq.cmd + pq）冲突修复，并在终端中快速验证 CLI 可用性。',
        'Manage current-user PATH registration, repair paired shims (pq.cmd + pq), and verify CLI availability in a terminal.',
      )}
      badge={
        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusPillClass(cliTone)}`}>
          {!cliStatus?.available
            ? l('未检测到 CLI 包', 'Not installed')
            : cliHasErrors
              ? l('PATH 存在遮蔽冲突', 'PATH conflict')
              : cliTone === 'warning'
                ? l('待配置', 'Needs setup')
                : l('已就绪', 'Ready')}
        </span>
      }
      action={
        cliStatus?.available ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              disabled={updatingCliPath || !cliUserPathSupported}
              onClick={() => onUpdateCliPath(cliUserPathRegistered ? 'remove' : 'add')}
            >
              {updatingCliPath
                ? l('处理中...', 'Updating...')
                : cliUserPathRegistered
                  ? l('移出用户 PATH', 'Remove from user PATH')
                  : l('加入用户 PATH', 'Add to user PATH')}
            </Button>
            <Button
              size="sm"
              variant={cliShadowers.length > 0 ? 'primary' : undefined}
              disabled={updatingCliPath}
              onClick={() => onUpdateCliPath('fix-shims')}
            >
              {l('一键修复双垫片', 'Fix paired shims')}
            </Button>
          </div>
        ) : undefined
      }
    >
      <SettingsRow>
        <div className="space-y-1.5 text-xs leading-5 text-[var(--pq-text-muted)]">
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
              <span className="font-mono text-[11px] text-[var(--pq-text-faint)]">{cliStatus.resolvedPathCommand}</span>
            </div>
          ) : null}
          {cliStatus?.entry ? (
            <div className="break-all">
              <span className="font-medium text-[var(--pq-text)]">{l('CLI 入口', 'CLI entry')}:</span>{' '}
              <span className="font-mono text-[11px] text-[var(--pq-text-faint)]">{cliStatus.entry}</span>
            </div>
          ) : null}
          {!cliStatus?.available ? (
            <div className="text-[11px] text-[var(--pq-text-faint)]">
              {l(
                '安装包含 cli.cjs 的正式版本后，可直接通过 pq 命令执行批量索引、检索与诊断。',
                'Once a build with cli.cjs is installed, use the pq command for batch indexing, search, and diagnostics.',
              )}
            </div>
          ) : null}
        </div>

        {cliShadowers.length > 0 || cliIssues.length > 0 ? (
          <div
            role="alert"
            className={`rounded-[var(--pq-radius-sm)] border px-3 py-2 text-[11px] leading-4 ${statusPillClass(
              cliHasErrors ? 'error' : 'warning',
            )}`}
          >
            <div className="font-medium">
              {cliShadowers.length > 0
                ? l('检测到 PATH 同名遮蔽或冲突', 'PATH shadowing or conflict detected')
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

        {cliPathNotice ? (
          <div
            role="status"
            className={`rounded-[var(--pq-radius-sm)] border px-3 py-2 text-[11px] ${statusPillClass('healthy')}`}
          >
            {cliPathNotice}
          </div>
        ) : null}

        {cliPathError ? (
          <div
            role="alert"
            className={`rounded-[var(--pq-radius-sm)] border px-3 py-2 text-[11px] ${statusPillClass('error')}`}
          >
            {cliPathError}
          </div>
        ) : null}
      </SettingsRow>

      <SettingsRow
        label={l('终端验证命令', 'Terminal verification commands')}
        description={l(
          '点击复制命令并在新终端中执行，验证 PATH 生效与热进程交互。',
          'Copy any command and run it in a new terminal to verify PATH resolution and REPL startup.',
        )}
      >
        <div className="flex flex-wrap gap-2">
          {VERIFY_COMMANDS.map((item) => {
            const isCopied = copiedCommandId === item.id;
            return (
              <div
                key={item.id}
                className="flex items-center gap-2 rounded-[var(--pq-radius-sm)] border border-[var(--pq-border)] bg-[var(--pq-surface-2)] py-1 pl-2.5 pr-1.5"
              >
                <code className="font-mono text-[11px] text-[var(--pq-text)]">{item.command}</code>
                <Button
                  size="sm"
                  aria-label={l(`复制命令 ${item.command}`, `Copy command ${item.command}`)}
                  onClick={() => { void handleCopyCommand(item.id, item.command); }}
                >
                  {isCopied ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={1.9} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                  {isCopied ? l('已复制', 'Copied') : l('复制', 'Copy')}
                </Button>
              </div>
            );
          })}
        </div>
        {copyFailed ? (
          <div role="alert" className="text-[11px] text-[var(--pq-danger)]">
            {l('剪贴板写入失败，请手动复制命令。', 'Clipboard copy failed. Copy the command manually.')}
          </div>
        ) : null}
      </SettingsRow>
    </SettingsGroup>
  );
}
