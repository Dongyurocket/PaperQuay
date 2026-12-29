import { useCallback, useRef } from 'react';
import type { PdfViewerZoomController } from '../../pdf/PdfViewer';
import { attachmentZoomKey, restoreZoom, zoomValue } from '../readerPdfViewState';

export function useAttachmentZoom(workspaceId: string, attachmentId?: string, report?: (value: string) => void) {
  const key = attachmentZoomKey(workspaceId, attachmentId);
  const controller = useRef<PdfViewerZoomController | null>(null);
  const pane = useRef<HTMLElement | null>(null);
  const initialized = useRef<string | null>(null);
  const onZoomLabelChange = useCallback((label: string) => {
    report?.(label);
    const value = zoomValue(label);
    if (!key || !value || !controller.current) return;
    try {
      if (initialized.current !== key) {
        // PDF.js emits a temporary 100% before pagesinit applies fit width.
        if (value !== 'page-width') return;
        initialized.current = key;
        const saved = window.localStorage.getItem(key);
        if (saved && saved !== value) {
          const viewer = pane.current?.querySelector<HTMLElement>('.pdfViewer');
          const scale = Number(viewer?.style.getPropertyValue('--scale-factor'));
          const fitPercent = scale > 0 ? scale * 100 * 72 / 96 : 100;
          restoreZoom(controller.current, saved, fitPercent);
        }
        return;
      }
      window.localStorage.setItem(key, value);
    } catch {
      // Storage may be disabled or full. Keep the viewer usable.
    }
  }, [key, report]);
  const setPane = useCallback((node: HTMLElement | null) => {
    pane.current = node;
  }, []);
  return { controller, onZoomLabelChange, setPane };
}
