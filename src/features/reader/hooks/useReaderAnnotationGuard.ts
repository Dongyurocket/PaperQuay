import { useCallback, useEffect, useRef } from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import { confirmAction } from '../../../ui/confirmHost';
import type { WorkspaceItem } from '../../../types/reader';
import { canLeavePdf, isAnnotationEdit } from '../readerPdfViewState';

export function useReaderAnnotationGuard(
  tabId: string,
  view: WorkspaceItem,
  onPin: (tabId: string, document?: WorkspaceItem) => void,
) {
  const l = useLocaleText();
  const root = useRef<HTMLDivElement>(null);
  const changes = useRef(0);
  const prompting = useRef(false);

  useEffect(() => {
    const host = root.current;
    if (!host || !view.activeAttachmentId) return;
    const track = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.reader-left-pane')) return;
      const editor = target.closest('.freeTextEditor, .inkEditor, .highlightEditor, .annotationLayer input, .annotationLayer textarea, .annotationLayer select') ??
        (event.type === 'keydown' && host.querySelector('.reader-left-pane .annotationEditorLayer .selectedEditor'));
      const drawing = event.type === 'pointermove'
        ? (event as PointerEvent).buttons === 1
        : Boolean(target.closest('.annotationEditorLayer.inkEditing, .editToolbar .delete, button[aria-label="删除所选"], button[aria-label="Delete Selected"]'));
      if (!isAnnotationEdit(event.type, Boolean(editor), drawing, (event as KeyboardEvent).key)) return;
      if (++changes.current === 1) onPin(tabId, view);
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (changes.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    const events = ['input', 'cut', 'paste', 'pointerdown', 'pointermove', 'keydown'];
    for (const event of events) host.addEventListener(event, track, true);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      for (const event of events) host.removeEventListener(event, track, true);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  }, [onPin, tabId, view]);

  const release = useCallback(async () => {
    if (prompting.current) return false;
    prompting.current = true;
    try {
      const saved = await canLeavePdf(() => changes.current, () => confirmAction({
        title: l('已导出当前 PDF 的批注？', 'Have you exported the annotations?'),
        description: l('若还未保存，请返回阅读器，在更多菜单中导出标注 PDF。切换后将关闭当前编辑器。',
          'To save edits, return to the reader and export the annotated PDF from More. Switching closes this editor.'),
        confirmLabel: l('已导出，继续', 'Exported, continue'),
        cancelLabel: l('返回阅读器', 'Back to reader'),
        danger: true,
      }));
      if (saved && changes.current) {
        changes.current = 0;
        onPin(tabId);
      }
      return saved;
    } finally {
      prompting.current = false;
    }
  }, [l, onPin, tabId]);
  return { root, release };
}
