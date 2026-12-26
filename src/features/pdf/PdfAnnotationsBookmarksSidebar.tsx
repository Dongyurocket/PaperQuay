import { useEffect, useState } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { deletePdfBookmark, listPdfBookmarks, upsertPdfBookmark, type PdfBookmark } from '../../services/pdfBookmarks';
import type { Note } from '../../types/notes';
import { TextInputDialog } from '../../ui/textInputDialog';
import { toast } from '../../ui/toast';
import { colorName, colors, markBackgrounds, markColor } from './PdfAnnotationLayer';

export function PdfAnnotationsBookmarksSidebar({ paperId, notes, page, jump }: {
  paperId:string; notes:Note[]; page:number; jump:(pageIndex:number)=>void;
}) {
  const l = useLocaleText();
  const [bookmarks,setBookmarks] = useState<PdfBookmark[]>([]);
  const [showBookmarks,setShowBookmarks] = useState(false);
  const [filter,setFilter] = useState('');
  const [edit,setEdit] = useState<PdfBookmark>();
  const [busy,setBusy] = useState(false);
  const [revision,setRevision] = useState(0);
  const visible = notes.filter(note => !filter || markColor(note) === filter);
  useEffect(() => {
    let current = true;
    void listPdfBookmarks(paperId).then(rows => {
      if (current) setBookmarks(rows);
    }).catch(() => { if (current) toast.error(l('读取书签失败','Could not load bookmarks')); });
    return () => { current = false; };
  },[paperId,l,revision]);

  async function change(action:()=>Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      setEdit(undefined);
      setRevision(value => value+1);
    } catch {
      toast.error(l('更新书签失败','Could not update bookmark'));
    } finally {
      setBusy(false);
    }
  }

  const pageLabel = (n:number) => l(`第 ${n} 页`,`Page ${n}`);
  return <div className="min-h-0 flex-1 space-y-3 overflow-auto p-2 text-xs text-[var(--pq-text)]">
    <div className="flex flex-wrap gap-1">
      <button className="pq-button" aria-pressed={!showBookmarks} onClick={() => setShowBookmarks(false)}>{l('批注','Annotations')}</button>
      <button className="pq-button" aria-pressed={showBookmarks} onClick={() => setShowBookmarks(true)}>{l('书签','Bookmarks')}</button>
    </div>
    {showBookmarks ? <>
      <button className="pq-button-primary" disabled={busy} onClick={() => change(() => upsertPdfBookmark({paperId,pageNumber:page,title:pageLabel(page)}))}>
        {l('添加当前页书签','Bookmark current page')}
      </button>
      {bookmarks.map(item => <div key={item.id} className="flex flex-wrap items-center gap-1 border-t border-[var(--pq-border)] pt-2">
        <button className="w-full break-words text-left hover:underline" onClick={() => jump(item.pageNumber - 1)}>{item.pageNumber} · {item.title}</button>
        <button className="pq-button" disabled={busy} onClick={() => setEdit(item)}>{l('重命名','Rename')}</button>
        <button className="pq-button" disabled={busy} onClick={() => change(() => deletePdfBookmark(item.id))}>{l('删除','Delete')}</button>
      </div>)}
      {edit && <TextInputDialog open title={l('重命名书签','Rename bookmark')} label={l('标题','Title')} initialValue={edit.title}
        busy={busy} confirmLabel={l('保存','Save')} cancelLabel={l('取消','Cancel')} onClose={() => setEdit(undefined)}
        onSubmit={title => change(() => upsertPdfBookmark({id:edit.id,paperId,pageNumber:edit.pageNumber,title,color:edit.color,note:edit.note}))}/>}
    </> : <>
      <div className="flex flex-wrap gap-1">
        <button className="pq-chip" aria-pressed={!filter} onClick={() => setFilter('')}>{l('全部','All')}</button>
        {colors.map(color => <button key={color} aria-pressed={filter === color} onClick={() => setFilter(color)}
          className="pq-chip aria-pressed:ring-2 aria-pressed:ring-[var(--pq-accent)]">
          <span className="mr-1 inline-block size-3 rounded-full" style={{ backgroundColor: markBackgrounds[color] }}/>
          {colorName(color,l)}
        </button>)}
      </div>
      {!visible.length && <p>{l('暂无批注','No annotations')}</p>}
      {visible.map(note => <button className="block w-full space-y-1 break-words border-t border-[var(--pq-border)] py-2 text-left hover:bg-[var(--pq-hover)]"
        key={note.id} onClick={() => jump(note.pdfLocation!.pageNumber - 1)}>
        <span className="block text-[var(--pq-accent)]">{pageLabel(note.pdfLocation!.pageNumber)} · {colorName(markColor(note),l)}</span>
        <span className="line-clamp-3">{note.contentText || note.content || note.title}</span>
      </button>)}
    </>}
  </div>;
}
