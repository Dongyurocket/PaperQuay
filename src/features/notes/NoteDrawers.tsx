import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import {
  emptyNoteTrash, listNoteRevisions, listNoteTrash, purgeNote, restoreNote, restoreNoteRevision,
  type NoteRevision, type NoteSummary, type NotesVaultSyncStats,
} from '../../services/notes';
import type { Note } from '../../types/notes';
import { confirmAction } from '../../ui/confirmHost';
import { Button } from '../../ui/button';
import { revealLocalPath } from '../../services/desktop';
import { Dialog } from '../../ui/dialog';
import { toast } from '../../ui/toast';
import { noteDisplayTitle } from './notesDisplay';
import { noteErrorMessage } from './notesText';

function Drawer({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const id = useId();
  const l = useLocaleText();
  return (
    <Dialog open onClose={close} labelledBy={id} className="!absolute inset-y-0 right-0 flex !rounded-none flex-col p-4 text-sm">
      <div className="mb-3 flex items-center justify-between">
        <h2 id={id} className="font-semibold">{title}</h2>
        <Button size="sm" onClick={close}>{l('关闭', 'Close')}</Button>
      </div>
      <div className="min-h-0 space-y-3 overflow-y-auto">{children}</div>
    </Dialog>
  );
}

export function TrashDrawer({ generation, restored }: { generation: number; restored: (note: Note) => void }) {
  const l = useLocaleText();
  const lRef = useRef(l);
  lRef.current = l;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<NoteSummary[] | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const token = ++request.current;
    try {
      const result = await listNoteTrash();
      if (token === request.current) setItems(result);
    } catch (error) {
      if (token === request.current) toast.error(noteErrorMessage(error, lRef.current));
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh, generation, open]);

  const mutate = async (action: 'restore' | 'purge' | 'empty', item?: NoteSummary) => {
    if (busy) return;
    if (action !== 'restore' && !await confirmAction({
      title: action === 'empty' ? l('清空回收站？', 'Empty Trash?') : l('永久删除笔记？', 'Permanently delete note?'),
      description: l('此操作无法撤销。', 'This action cannot be undone.'),
      danger: true,
    })) return;
    setBusy(true);
    try {
      if (action === 'restore' && item) {
        restored(await restoreNote(item.id));
        setOpen(false);
      } else if (action === 'purge' && item) {
        await purgeNote(item.id);
      } else if (action === 'empty') {
        await emptyNoteTrash();
      }
      if (action !== 'restore') await refresh();
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    } finally {
      setBusy(false);
    }
  };
  const title = l('回收站', 'Trash');
  return (
    <>
      <Button className="m-2" onClick={() => setOpen(true)}>
        {title} ({items?.length ?? '…'})
      </Button>
      {open && <Drawer title={title} close={() => setOpen(false)}>
        <p>{l('删除的笔记保留 30 天。', 'Deleted notes are retained for 30 days.')}</p>
        <Button variant="danger" size="sm" disabled={busy || !items?.length}
          onClick={() => void mutate('empty')}>{l('清空回收站', 'Empty Trash')}</Button>
        {items?.length === 0 && <p role="status">{l('回收站为空', 'Trash is empty')}</p>}
        {items?.map((item) => (
          <article key={item.id} className="pq-panel space-y-2 p-3">
            <h3 className="break-words font-medium">{noteDisplayTitle(item.title, l)}</h3>
            {item.deletedAt && <p>{new Date(item.deletedAt).toLocaleString()}</p>}
            <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{item.contentText || item.excerpt}</p>
            <div className="flex gap-2">
              <Button size="sm" disabled={busy}
                onClick={() => void mutate('restore', item)}>{l('恢复', 'Restore')}</Button>
              <Button variant="danger" size="sm" disabled={busy}
                onClick={() => void mutate('purge', item)}>{l('永久删除', 'Delete permanently')}</Button>
            </div>
          </article>
        ))}
      </Drawer>}
    </>
  );
}

export function RevisionDrawer({ note, sourceId, disabled, restored, close }: {
  note: Note;
  sourceId: string;
  disabled: boolean;
  restored: (note: Note) => void;
  close: () => void;
}) {
  const l = useLocaleText();
  const [items, setItems] = useState<NoteRevision[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void listNoteRevisions(note.id).then((list) => {
      if (!cancelled) setItems(list);
    }).catch((error) => toast.error(noteErrorMessage(error, l)));
    return () => { cancelled = true; };
  }, [note.id, note.updatedAt, l]);

  const restore = async (item: NoteRevision) => {
    if (disabled || busy || !await confirmAction({
      title: l('恢复此版本？', 'Restore this version?'),
      description: l('将替换当前标题和正文。', 'This replaces the current title and body.'),
    })) return;
    setBusy(true);
    try {
      restored(await restoreNoteRevision(note.id, item.id, note.updatedAt, sourceId));
      close();
    } catch (error) {
      toast.error(noteErrorMessage(error, l));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Drawer title={l('版本历史', 'Version history')} close={() => { if (!busy) close(); }}>
      <h3>{l('当前版本', 'Current version')} · {noteDisplayTitle(note.title, l)}</h3>
      <p className="max-h-44 overflow-auto whitespace-pre-wrap break-words">{note.contentText?.trim() || l('此版本无文本预览', 'No text preview for this version')}</p>
      {disabled && <p>{l('请先保存编辑并解决冲突。', 'Save your edits and resolve conflicts first.')}</p>}
      {!items.length && <p>{l('暂无历史版本', 'No versions available')}</p>}
      {items.map((item) => (
        <article className="pq-panel space-y-2 p-3" key={item.id}>
          <p className="text-xs text-[var(--pq-text-muted)]">
            {new Date(item.createdAt).toLocaleString()} · {/mcp/i.test(item.reason) ? 'MCP'
              : /vault/i.test(item.reason) ? 'Vault' : l('检查点', 'Checkpoint')}
          </p>
          <h3 className="break-words font-medium">{noteDisplayTitle(item.title, l)}</h3>
          <p className="max-h-60 overflow-auto whitespace-pre-wrap break-words">{item.contentText?.trim() || l('此版本无文本预览', 'No text preview for this version')}</p>
          <Button size="sm" disabled={disabled || busy}
            onClick={() => void restore(item)}>{l('恢复此版本', 'Restore version')}</Button>
        </article>
      ))}
    </Drawer>
  );
}

export function VaultConflictDrawer({ stats, close, retry }: {
  stats: NotesVaultSyncStats;
  close: () => void;
  retry: () => void;
}) {
  const l = useLocaleText();
  return (
    <Drawer title={l('同步冲突', 'Vault conflicts')} close={close}>
      <p>{l(`发现 ${stats.conflicts} 处冲突。`, `${stats.conflicts} conflicts found.`)}</p>
      <p className="break-all">{stats.vaultDir}</p>
      <p>{l('在此目录查找 --conflict-*.md 副本。将需要的修改合并到对应的原文件，保留来源锚点，然后重新同步。',
        'Find the --conflict-*.md copies in this folder. Merge the edits you want into the original files, keep their source anchors, then sync again.')}</p>
      <Button onClick={async () => {
        try {
          const result = await revealLocalPath(stats.vaultDir);
          if (!result.ok) toast.error(l('无法打开同步目录', 'Unable to open the sync folder'));
        } catch {
          toast.error(l('无法打开同步目录', 'Unable to open the sync folder'));
        }
      }}>{l('打开目录', 'Open folder')}</Button>
      <Button variant="primary" onClick={retry}>{l('重新同步', 'Sync again')}</Button>
    </Drawer>
  );
}
