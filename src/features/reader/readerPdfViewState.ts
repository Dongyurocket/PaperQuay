export function attachmentZoomKey(workspaceId: string, attachmentId?: string) {
  return attachmentId ? 'paperquay:pdf-zoom:' + JSON.stringify([workspaceId, attachmentId]) : null;
}

export function zoomValue(label: string) {
  if (/^(Fit width|适合宽度)$/i.test(label)) return 'page-width';
  if (/^(Fit page|适合页面)$/i.test(label)) return 'page-fit';
  return /^\d{1,4}%$/.test(label) ? label : null;
}

interface ZoomControl {
  setZoomPreset(value: 'page-width' | 'page-fit' | '100%'): void;
  zoomIn(): void;
  zoomOut(): void;
}

// The reader's controller exposes fit presets and PDF.js rounded scale steps.
export function restoreZoom(viewer: ZoomControl, value: string, fitPercent = 100) {
  if (value === 'page-width' || value === 'page-fit') {
    viewer.setZoomPreset(value);
    return;
  }
  if (!/^\d{1,4}%$/.test(value)) return;
  const target = parseInt(value, 10);
  if (target < 10 || target > 1000) return;
  // Prefer the fitted starting scale when it can reproduce the exact steps.
  function stepsFrom(start: number) {
    let percent = start;
    const direction = start < target ? 1 : -1;
    let count = 0;
    while (percent !== target && count < 40) {
      const next = direction > 0
        ? Math.min(1000, Math.ceil(Math.round(percent * 1.1) / 10) * 10)
        : Math.max(10, Math.floor(Math.round(percent / 1.1) / 10) * 10);
      if (Math.abs(next - target) >= Math.abs(percent - target)) break;
      count++;
      percent = next;
    }
    return { error: Math.abs(target - percent), steps: count * direction };
  }
  const fitted = stepsFrom(fitPercent);
  const standard = stepsFrom(100);
  const useStandard = standard.error < fitted.error || fitPercent === 100;
  if (useStandard) viewer.setZoomPreset('100%');
  const { steps } = useStandard ? standard : fitted;
  for (let i = 0; i < Math.abs(steps); i++) {
    if (steps > 0) viewer.zoomIn();
    else viewer.zoomOut();
  }
}

export function isAnnotationEdit(type: string, editor: boolean, drawing: boolean, key: string) {
  if (type === 'pointerdown') return drawing;
  if (!editor) return false;
  if (type === 'keydown') return key === 'Backspace' || key === 'Delete';
  return type === 'input' || type === 'cut' || type === 'paste' ||
    (type === 'pointermove' && drawing);
}

export async function canLeavePdf(revision: () => number, confirmSaved: () => Promise<boolean>) {
  const before = revision();
  return before === 0 || (await confirmSaved() && before === revision());
}
