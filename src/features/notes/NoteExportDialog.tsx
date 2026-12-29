import { useId, useState } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { selectDirectory } from '../../services/desktop';
import { exportNotes, type NoteExportOptions } from '../../services/notes';
import type { Note, NoteFolder } from '../../types/notes';
import { Button } from '../../ui/button';
import { Dialog } from '../../ui/dialog';
import { toast } from '../../ui/toast';
import { noteDisplayTitle } from './notesDisplay';

interface Props {
  note: Note | null;
  folders: NoteFolder[];
  folderId: string | null;
  paths: Map<string, string>;
}

export function NoteExportDialog({ note, folders, folderId, paths }: Props) {
  const l = useLocaleText();
  const titleId = useId();
  const [scope, setScope] = useState<string | null>(null);
  const [format, setFormat] = useState<NoteExportOptions['format']>('markdown');
  const [style, setStyle] = useState<NoteExportOptions['citationStyle']>('none');
  const [extract, setExtract] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const selected = folders.find((folder) => folder.id === folderId) ?? folders[0];

  async function submit() {
    if (busy || scope === null || (!scope && !note)) return;
    setBusy(true);
    setError(false);
    try {
      const targetDir = await selectDirectory(l('选择导出目录', 'Choose export directory'));
      if (!targetDir) return;
      const result = await exportNotes(scope ? { folderId: scope } : { noteId: note!.id }, {
        targetDir, format, citationStyle: style, extractImages: format !== 'pdf' && extract,
      });
      toast.success(l(`已导出 ${result.files.length} 篇笔记`, `Exported ${result.files.length} notes`));
      setScope(null);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Button disabled={!note && !selected} onClick={() => {
        setError(false);
        setScope(note ? '' : selected.id);
      }}>{l('导出笔记', 'Export notes')}</Button>
      {scope !== null && (
        <Dialog open labelledBy={titleId} onClose={() => { if (!busy) setScope(null); }}
          className="w-full max-w-md space-y-4 overflow-y-auto p-5 text-sm text-[var(--pq-text)]">
          <h2 id={titleId} className="text-base font-semibold">{l('导出笔记', 'Export notes')}</h2>
          <fieldset disabled={busy} className="min-w-0 space-y-3">
            <label className="grid gap-1">
              {l('导出范围', 'Export scope')}
              <select className="pq-input w-full" value={scope} onChange={(event) => setScope(event.target.value)}>
                {note && <option value="">{l('当前笔记', 'Current note')} · {noteDisplayTitle(note.title, l)}</option>}
                {folders.map((folder) => <option key={folder.id} value={folder.id}>
                  {l('文件夹', 'Folder')} · {paths.get(folder.id) || folder.name}
                </option>)}
              </select>
            </label>
            <p className="text-xs text-[var(--pq-text-muted)]">{scope
              ? l('包含子文件夹中的已保存笔记。', 'Includes saved notes in subfolders.')
              : l('导出最近保存的版本。', 'Exports the last saved version.')}</p>
            <label className="grid gap-1">
              {l('文件格式', 'File format')}
              <select className="pq-input" value={format} onChange={(event) => setFormat(event.target.value as typeof format)}>
                <option value="markdown">Markdown</option>
                <option value="html">HTML</option>
                <option value="pdf">PDF</option>
              </select>
            </label>
            <label className="grid gap-1">
              {l('参考文献格式', 'Reference style')}
              <select className="pq-input" value={style} onChange={(event) => setStyle(event.target.value as typeof style)}>
                <option value="none">{l('不附参考文献', 'No references')}</option>
                <option value="gbt7714">GB/T 7714</option>
                <option value="apa7">APA 7</option>
                <option value="ieee">IEEE</option>
              </select>
            </label>
            {format !== 'pdf' && <label className="flex items-center gap-2">
              <input type="checkbox" checked={extract} onChange={(event) => setExtract(event.target.checked)} />
              {l('将图片另存到相邻文件夹', 'Save images in an adjacent folder')}
            </label>}
          </fieldset>
          {error && <p role="alert" className="rounded-lg bg-[var(--pq-error-bg)] p-2 text-[var(--pq-danger)]">{l('导出失败，请检查目录及图片访问权限。', 'Export failed. Check folder and image permissions.')}</p>}
          <div className="flex justify-end gap-2">
            <Button disabled={busy} onClick={() => setScope(null)}>{l('取消', 'Cancel')}</Button>
            <Button disabled={busy} variant="primary" onClick={() => void submit()}>
              {busy ? l('正在导出…', 'Exporting…') : l('选择目录并导出', 'Choose folder and export')}
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}
