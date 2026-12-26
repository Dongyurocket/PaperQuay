import { useEffect, useState } from 'react';

import { listApprovedRoots, revokeApprovedRoot, type ApprovedRoot } from '../../services/desktop';
import { Button } from '../../ui/button';
import { confirmAction } from '../../ui/confirmHost';
import { SettingsGroup } from './settingsPrimitives';
import type { SettingsLocalizer } from './settingsTypes';

export function AuthorizedFoldersSection({ active, l }: { active: boolean; l: SettingsLocalizer }) {
  return active ? <AuthorizedFoldersList l={l} /> : null;
}

function AuthorizedFoldersList({ l }: { l: SettingsLocalizer }) {
  const [roots, setRoots] = useState<ApprovedRoot[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<'load' | 'revoke' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const revokeLabel = l('撤销授权', 'Revoke');

  useEffect(() => {
    let disposed = false;
    void listApprovedRoots().then((result) => {
      if (!disposed) setRoots(result.roots);
    }).catch(() => {
      if (!disposed) setFailure('load');
    });
    return () => { disposed = true; };
  }, [attempt]);

  async function revoke(path: string) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      const confirmed = await confirmAction({
        title: l('撤销此文件夹的授权？', 'Revoke access to this folder?'),
        description: l(
          '再次访问时可能需要重新选择此文件夹。文件会保留。\n' + path,
          'You may need to select this folder again to regain access. Your files will be kept.\n' + path,
        ),
        confirmLabel: revokeLabel,
        danger: true,
      });
      if (!confirmed) return;
      const result = await revokeApprovedRoot(path);
      setRoots(result.roots);
      if (!result.revoked && result.roots.some((root) => root.path === path)) setFailure('revoke');
    } catch {
      setFailure('revoke');
    } finally {
      setBusy(false);
    }
  }

  const accessLabels = {
    read: l('只读', 'Read only'),
    write: l('只写', 'Write only'),
    readwrite: l('读写', 'Read and write'),
  };
  return (
    <SettingsGroup title={l('已授权文件夹', 'Authorized folders')}>
      {failure && <div role="alert" className="flex items-center gap-2 p-3 text-sm text-[var(--pq-danger)]">
        {failure === 'load'
          ? l('无法读取已授权文件夹。', 'Could not load authorized folders.')
          : l('撤销失败，请重试。', 'Could not revoke access. Try again.')}
        {failure === 'load' && <Button size="sm" variant="secondary" onClick={() => {
          setFailure(null);
          setAttempt((value) => value + 1);
        }}>{l('重试', 'Retry')}</Button>}
      </div>}
      {!roots?.length && !failure && <p role="status" className="p-3 text-sm text-[var(--pq-text-muted)]">
        {roots ? l('暂无已授权文件夹。', 'No authorized folders.') : l('正在加载…', 'Loading…')}
      </p>}
      {roots?.map(({ path, access }) => (
        <div key={path} className="flex items-center gap-3 p-3 text-sm text-[var(--pq-text)]">
          <div className="min-w-0 flex-1 break-all">
            <bdi>{path}</bdi>
            <div className="text-xs text-[var(--pq-text-muted)]">{accessLabels[access]}</div>
          </div>
          <Button size="sm" variant="secondary" disabled={busy} aria-label={revokeLabel + ' ' + path}
            onClick={() => void revoke(path)}>{revokeLabel}</Button>
        </div>
      ))}
    </SettingsGroup>
  );
}
