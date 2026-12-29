export const ASSISTANT_PANEL_WIDTH_STORAGE_KEY = 'paper-reader-assistant-panel-width-v1';
export const MIN_ASSISTANT_PANEL_WIDTH = 280;
export const MAX_ASSISTANT_PANEL_WIDTH = 9999;
export const ASSISTANT_PANEL_MIN_MAIN_WIDTH = 120;
export const MIN_LEFT_PANE_RATIO = 0.28;
export const MAX_LEFT_PANE_RATIO = 0.72;
export const PANE_RATIO_STORAGE_KEY = 'paper-reader-pane-ratio-v2';

export function getAssistantPanelMaxWidth(mainWidth: number): number {
  const availableWidth = Number.isFinite(mainWidth)
    ? mainWidth - ASSISTANT_PANEL_MIN_MAIN_WIDTH
    : MAX_ASSISTANT_PANEL_WIDTH;
  return Math.max(
    MIN_ASSISTANT_PANEL_WIDTH,
    Math.min(MAX_ASSISTANT_PANEL_WIDTH, availableWidth),
  );
}

export function clampAssistantPanelWidthToMainWidth(
  width: number,
  mainWidth: number,
): number {
  if (!Number.isFinite(width)) {
    return MIN_ASSISTANT_PANEL_WIDTH;
  }
  const maxWidth = Math.floor(getAssistantPanelMaxWidth(mainWidth));
  return Math.round(
    Math.min(maxWidth, Math.max(MIN_ASSISTANT_PANEL_WIDTH, width)),
  );
}

export function syncAssistantPanelWidthToHost(options: {
  currentWidth: number;
  hostWidth: number;
  resizing?: boolean;
  onClamp?: (nextWidth: number) => void;
}): number {
  if (
    options.resizing ||
    !Number.isFinite(options.hostWidth) ||
    options.hostWidth <= 0
  ) {
    return options.currentWidth;
  }
  const nextWidth = clampAssistantPanelWidthToMainWidth(
    options.currentWidth,
    options.hostWidth,
  );
  if (nextWidth !== options.currentWidth) {
    options.onClamp?.(nextWidth);
  }
  return nextWidth;
}

export interface ReaderWorkspaceDocument extends Pick<import('../../types/reader').WorkspaceItem,
  'primaryAttachmentId' | 'activeAttachmentId' | 'sourceRevision' | 'pdfVariants' | 'translatedAttachmentId'> {
  workspaceId: string;
  itemKey: string;
  title: string;
  creators: string;
  year: string;
  source: string;
  /** 文献库中附加的翻译版 PDF 路径（仅 native-library 文档可能有） */
  translatedPdfPath?: string;
}

export type LocaleTextFn = (zh: string, en: string) => string;

export function formatReaderDocumentSource(
  l: LocaleTextFn,
  currentDocument: ReaderWorkspaceDocument,
  selectedSectionTitle: string,
): string {
  return currentDocument.source === 'standalone'
    ? l('独立文献', 'Standalone Document')
    : `${l('本地文库', 'Local Library')} / ${selectedSectionTitle}`;
}

export function formatReaderDocumentMeta(
  l: LocaleTextFn,
  currentDocument: ReaderWorkspaceDocument,
): string {
  return `${currentDocument.creators || l('未知作者', 'Unknown Author')}${
    currentDocument.year ? ` · ${currentDocument.year}` : ''
  }`;
}

export function loadStoredBoolean(key: string, fallback = false): boolean {
  try {
    const rawValue = localStorage.getItem(key);

    return rawValue === null ? fallback : rawValue === 'true';
  } catch {
    return fallback;
  }
}

export function loadStoredNumber(key: string, fallback: number): number {
  try {
    const rawValue = Number(localStorage.getItem(key));

    return Number.isFinite(rawValue) ? rawValue : fallback;
  } catch {
    return fallback;
  }
}

export function clampPaneRatio(nextRatio: number): number {
  return Math.min(MAX_LEFT_PANE_RATIO, Math.max(MIN_LEFT_PANE_RATIO, nextRatio));
}

export function loadPaneRatio(): number {
  try {
    const rawRatio = localStorage.getItem(PANE_RATIO_STORAGE_KEY);
    if (rawRatio === null || rawRatio.trim() === '') {
      return 0.5;
    }
    const storedRatio = Number(rawRatio);

    return Number.isFinite(storedRatio) ? clampPaneRatio(storedRatio) : 0.5;
  } catch {
    return 0.5;
  }
}
