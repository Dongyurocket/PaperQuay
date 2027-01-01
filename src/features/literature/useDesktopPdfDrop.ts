import { useEffect } from 'react';
import { getCurrentWebview } from '../../platform/electron/webview';

interface UseDesktopPdfDropOptions {
  active?: boolean;
  onPdfPaths: (paths: string[]) => void;
  onDragStateChange?: (active: boolean) => void;
}

function isPdfPath(path: string): boolean {
  return path.trim().toLowerCase().endsWith('.pdf');
}

export function useDesktopPdfDrop({
  active = true,
  onPdfPaths,
  onDragStateChange,
}: UseDesktopPdfDropOptions) {
  useEffect(() => {
    if (!active) {
      onDragStateChange?.(false);
      return undefined;
    }

    let disposed = false;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) {
          return;
        }

        if (event.payload.type === 'enter' || event.payload.type === 'over') {
          onDragStateChange?.(true);
          return;
        }

        if (event.payload.type === 'leave') {
          onDragStateChange?.(false);
          return;
        }

        onDragStateChange?.(false);

        const pdfPaths = event.payload.paths.filter(isPdfPath);

        if (pdfPaths.length > 0) {
          onPdfPaths(pdfPaths);
        }
      })
      .then((nextUnlisten) => {
        if (disposed) {
          nextUnlisten();
          return;
        }

        unlisten = nextUnlisten;
      })
      .catch(() => {
        onDragStateChange?.(false);
      });

    return () => {
      disposed = true;
      onDragStateChange?.(false);
      unlisten?.();
    };
  }, [active, onDragStateChange, onPdfPaths]);
}
