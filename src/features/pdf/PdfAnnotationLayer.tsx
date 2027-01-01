import { Button, IconButton } from '../../ui/button';
import { hasVisibleReaderLayer } from '../reader/readerEscape';
import { memo, useEffect, useRef, useState, type RefObject, type MutableRefObject } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { createPortal } from 'react-dom';
import { NOTE_CHANGED_EVENT } from '../../app/appEvents';
import { useLocaleText } from '../../i18n/uiLanguage';
import { createNote, listAllNotes } from '../../services/notes';
import { selectSavePdfPath, writeLocalBinaryFile } from '../../services/desktop';
import { useTabsStore } from '../../stores/useTabsStore';
import type { Note } from '../../types/notes';
import type { TextSelectionPayload } from '../../types/reader';
import { TextInputDialog } from '../../ui/textInputDialog';
import { toast } from '../../ui/toast';
import { bboxToCssStyle, type PageSize } from '../../utils/bbox';
import { normalizePathForCompare } from '../../utils/path';
import { createSelectionNoteDraft, titleFromText } from '../notes/noteUtils';
import { buildAnnotatedFileName, resolveBBoxBaseSize } from './pdfViewerUtils';

export const markBackgrounds = {
  yellow: 'var(--pq-mark-yellow-bg)',
  green: 'var(--pq-mark-green-bg)',
  blue: 'var(--pq-mark-blue-bg)',
  pink: 'var(--pq-mark-pink-bg)',
  purple: 'var(--pq-mark-purple-bg)',
  gray: 'var(--pq-mark-gray-bg)',
} as const;
export const colors = Object.keys(markBackgrounds) as (keyof typeof markBackgrounds)[];
export function markColor(note: Note) {
  const value = note.pdfLocation?.highlightColor ?? '';
  return /^#[a-f0-9]{6}$/i.test(value) ? value : colors.find(color => color === value) ?? 'yellow';
}

function markPaint(note: Note, theme?: CSSStyleDeclaration) {
  const color = markColor(note);
  const preset = colors.find(name => name === color);
  if (!preset) return color;
  const paint = markBackgrounds[preset];
  return theme ? theme.getPropertyValue(paint.slice(4, -1)) : paint;
}
export function colorName(color:string, l:(zh:string,en:string) => string) {
  const names:Record<string,string> = {yellow:'黄色',green:'绿色',blue:'蓝色',pink:'粉色',purple:'紫色',gray:'灰色'};
  return l(names[color] ?? color,color);
}

export function usePdfNotes(active:boolean) {
  const paperId = useTabsStore(state => {
    const tab = state.tabs.find(item => item.id === state.activeTabId);
    return active && tab?.type === 'reader' && tab.documentId.startsWith('native-library:')
      ? tab.documentId.slice('native-library:'.length) : '';
  });
  const [snapshot,setSnapshot] = useState<{ id:string; notes:Note[] }>();
  const l = useLocaleText();
  useEffect(() => {
    setSnapshot(undefined);
    if (!paperId) return;
    let version = 0;
    const refresh = async () => {
      const token = ++version;
      try {
        const notes = await loadAnnotations(paperId);
        if (token === version) setSnapshot({ id:paperId, notes });
      } catch {
        if (token === version) toast.error(l('读取批注失败', 'Could not load annotations'));
      }
    };
    void refresh();
    window.addEventListener(NOTE_CHANGED_EVENT, refresh);
    return () => {
      version++;
      window.removeEventListener(NOTE_CHANGED_EVENT, refresh);
    };
  }, [paperId,l]);
  return { paperId, notes:snapshot?.id === paperId ? snapshot.notes : [] };
}

async function loadAnnotations(id:string) {
  const workspace = 'native-library:' + id;
  const notes = await listAllNotes({ paperId:workspace });
  return notes.filter(note => (note.paperId === id || note.paperId === workspace) &&
    !note.deletedAt && note.pdfLocation?.bbox && note.pdfLocation.pageNumber > 0)
    .sort((a,b) => a.pdfLocation!.pageNumber - b.pdfLocation!.pageNumber);
}

export const PdfAnnotationLayer = memo(function PdfAnnotationLayer({ notes, original, rendered }: {
  notes:Note[]; original:PageSize; rendered:PageSize;
}) {
  const l = useLocaleText();
  return <div className="pointer-events-none absolute inset-0">
    {notes.map(note => {
      const location = note.pdfLocation!;
      const style = bboxToCssStyle(location.bbox!, resolveBBoxBaseSize(location,original),rendered);
      const sticky = note.content && note.content !== note.excerpt && !note.anchors.length;
      return <div key={note.id} className="absolute" style={style}>
        <div className="absolute inset-0 opacity-60" style={{backgroundColor:markPaint(note)}}/>
        {sticky && <button type="button" data-annotation-ui="true" title={note.content}
          aria-label={l('便签', 'Sticky note') + ' · ' + note.content}
          onClick={() => useTabsStore.getState().openNoteTab(note.id,note.title)}
          className="pointer-events-auto absolute right-0 top-0 rounded-full bg-[var(--pq-accent-button-bg)] px-2 text-xs text-[var(--pq-accent-button-text)]">✎</button>}
      </div>;
    })}
  </div>;
});

export function PdfSelectionActions({ paperId, selection, name, container, dismiss, toolbarColor, highlightRef, host }: {
  paperId:string; selection:TextSelectionPayload; name:string; container:RefObject<HTMLDivElement | null>;
  dismiss:()=>void; toolbarColor?:string; host?: HTMLElement;
  highlightRef:MutableRefObject<(() => void) | null>;
}) {
  const l = useLocaleText();
  const [sticky,setSticky] = useState(false);
  const [noteText, setNoteText] = useState('');
  const noteButton = useRef<HTMLButtonElement>(null);
  const noteInput = useRef<HTMLInputElement>(null);
  useEffect(() => { if (sticky && host) noteInput.current?.focus(); }, [sticky, host]);
  const [busy,setBusy] = useState(false);
  async function save(color:string, comment = '', card = false) {
    if (!selection.pdfLocation?.bbox || busy) return;
    const pdfLocation = {...selection.pdfLocation, highlightColor:color};
    const workspace = 'native-library:' + paperId;
    setBusy(true);
    try {
      await createNote(card ? {
        ...createSelectionNoteDraft(workspace,{...selection,pdfLocation,source:'pdf',createdAt:Date.now()},name),
        pageKind:'excerpt',
      } : {
        paperId:workspace, type:'highlight', pdfLocation, excerpt:selection.text,
        title:titleFromText(comment || selection.text), content:comment || selection.text,
      });
      window.getSelection()?.removeAllRanges();
      dismiss();
      toast.success(l('批注已保存', 'Annotation saved'));
    } catch {
      toast.error(l('批注保存失败', 'Could not save annotation'));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    highlightRef.current = () => void save(toolbarColor ?? 'yellow');
    return () => { highlightRef.current = null; };
  });
  useEffect(() => {
    if (host) return;
    function clear(event:PointerEvent) {
      if (!sticky && !busy && event.target instanceof Element && !event.target.closest('[data-annotation-ui],button,[role="menu"]')) dismiss();
    }
    function escape(event:KeyboardEvent) {
      if (!sticky && !busy && !event.isComposing && !event.defaultPrevented && event.key === 'Escape' && !hasVisibleReaderLayer()) {
        event.preventDefault();
        dismiss();
      }
    }
    document.addEventListener('pointerdown',clear);
    document.addEventListener('keydown',escape);
    return () => {
      document.removeEventListener('pointerdown',clear);
      document.removeEventListener('keydown',escape);
    };
  }, [busy,sticky,dismiss,host]);
  const bounds = container.current?.getBoundingClientRect();
  const width = Math.min(330,window.innerWidth-16);
  const left = Math.max(8,Math.min(window.innerWidth-width-8,selection.anchorClientX-width/2));
  const top = Math.max(8,Math.min(window.innerHeight-56,
    (selection.anchorClientRect?.top ?? selection.anchorClientY ?? bounds?.top ?? 64) - 48));
  return createPortal(<>
    <fieldset style={host ? undefined : {display:sticky ? 'none' : undefined,top,left,width}} disabled={busy} data-annotation-popover data-annotation-ui="true" onMouseDown={event => event.preventDefault()}
      className={host ? "mt-2 flex flex-wrap items-center gap-1" : "fixed z-[90] flex flex-wrap items-center justify-center gap-1 rounded-[var(--pq-radius-md)] border border-[var(--pq-border)] bg-[var(--pq-surface-1)] p-1 text-xs text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]"}
      >
      <legend className="sr-only">{l('划词批注', 'Annotate selection')}</legend>
      {colors.map(color => <button key={color} type="button" title={colorName(color,l)}
        aria-label={l('高亮', 'Highlight') + ' · ' + colorName(color,l)} onClick={() => save(color)}
        className="size-6 rounded-full border border-[var(--pq-border-strong)]" style={{ backgroundColor: markBackgrounds[color] }}/>)}
      <Button size="sm" ref={noteButton} aria-expanded={sticky} onClick={() => setSticky(value => !value)}>{l('便签', 'Sticky note')}</Button>
      <Button size="sm" onClick={() => save(toolbarColor ?? 'yellow','',true)}>{l('摘录卡', 'Excerpt')}</Button>
      {!host && <IconButton size="sm" aria-label={l('关闭', 'Close')} onClick={dismiss}>×</IconButton>}
    </fieldset>
    {host && sticky && <form className="mt-1 flex items-center gap-1" onSubmit={event => {
      event.preventDefault();
      if (noteText.trim()) void save(toolbarColor ?? 'yellow', noteText.trim());
    }} onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        setSticky(false);
        noteButton.current?.focus();
      }
    }}>
      <input ref={noteInput} className="pq-input min-w-0 flex-1 text-xs" disabled={busy} value={noteText}
        aria-label={l('便签内容', 'Note text')} placeholder={l('便签内容', 'Note text')}
        onChange={event => setNoteText(event.target.value)} />
      <Button size="sm" type="submit" disabled={busy || !noteText.trim()}>{l('保存', 'Save')}</Button>
    </form>}
    <TextInputDialog open={!host && sticky} busy={busy} title={l('新建便签','New sticky note')} label={l('便签内容','Note text')}
      initialValue="" confirmLabel={l('保存','Save')} cancelLabel={l('取消','Cancel')} onClose={() => setSticky(false)}
      onSubmit={value => save(toolbarColor ?? 'yellow',value)}/>
  </>,host ?? document.body);
}

export async function exportFlattenedPdf(pdf:PDFDocumentProxy, paperId:string, name:string, directory:string, protectedPaths:string[], l:(zh:string,en:string)=>string) {
  const path = await selectSavePdfPath({ suggestedFileName:buildAnnotatedFileName(name || 'document.pdf'), initialDirectory:directory });
  if (!path) return;
  if (protectedPaths.some(source => source && normalizePathForCompare(source) === normalizePathForCompare(path))) {
    throw new Error(l('请选择其他文件', 'Choose a separate file'));
  }
  const [{ PDFDocument }, { AnnotationMode }, notes] = await Promise.all([
    import('pdf-lib'), import('pdfjs-dist'), paperId ? loadAnnotations(paperId) : Promise.resolve([]),
  ]);
  const result = await PDFDocument.create();
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error(l('画布不可用','Canvas unavailable'));
  const theme = getComputedStyle(document.documentElement);
  for (let number=1; number<=pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const size = page.getViewport({ scale:1 });
    const viewport = page.getViewport({ scale:Math.min(2,4096/Math.max(size.width,size.height)) });
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvasContext:context, viewport, annotationMode:AnnotationMode.ENABLE_STORAGE }).promise;
    for (const note of notes) {
      const location = note.pdfLocation!;
      if (location.pageNumber !== number) continue;
      const base = resolveBBoxBaseSize(location,size);
      const [x,y,right,bottom] = location.bbox!;
      const sx = viewport.width/base.width;
      const sy = viewport.height/base.height;
      context.save();
      context.fillStyle = markPaint(note,theme);
      context.globalAlpha = 0.55;
      context.fillRect(x*sx,y*sy,(right-x)*sx,(bottom-y)*sy);
      if (note.content && note.content !== note.excerpt && !note.anchors.length) {
        context.globalAlpha = 1;
        context.font = '20px sans-serif';
        const top = Math.max(0,y*sy-28);
        context.fillStyle = theme.getPropertyValue('--pq-surface-1');
        context.fillRect(0,top,canvas.width,28);
        context.fillStyle = theme.getPropertyValue('--pq-text');
        context.fillText(note.content,6,top+21,canvas.width-12);
      }
      context.restore();
    }
    const image = await result.embedJpg(canvas.toDataURL('image/jpeg',0.95));
    result.addPage([size.width,size.height]).drawImage(image,{ width:size.width,height:size.height });
  }
  await writeLocalBinaryFile(path,await result.save());
  return path;
}
