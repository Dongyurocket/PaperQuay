import {
  useEffect,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
export { useLocaleText as useReaderChatLocaleText } from '../../../i18n/uiLanguage';
import type { RagAggregateStatus } from '../../../services/ragIndexStatus';
import type { DocumentChatAttachment } from '../../../types/reader';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';

export interface QaScopePaperOption {
  id: string;
  title: string;
  titleZh?: string;
  categoryIds?: string[];
  ragBadge?: RagAggregateStatus;
}

export type ReaderChatLocaleText = (zh: string, en: string) => string;

export const CHAT_COMPOSER_COMPACT_WIDTH = 540;
export const CHAT_COMPOSER_ULTRA_COMPACT_WIDTH = 360;
export const CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT = 240;
export const CHAT_AUTO_SCROLL_BOTTOM_THRESHOLD = 96;

export const AT_DIRECTIVE_HINTS = [
  { token: '@page 1', zh: '注入第 N 页原文（如 @page 3 或 @page 2-4）', en: 'Pin page N text (e.g. @page 3 or @page 2-4)' },
  { token: '@refs', zh: '注入本文参考文献列表', en: "Pin this paper's references section" },
  { token: '@notes', zh: '注入当前文献关联笔记', en: 'Pin notes associated with this paper' },
  { token: '@annotations', zh: '注入当前文献 PDF 批注', en: 'Pin PDF annotations on this paper' },
] as const;

export function formatChatSessionTime(timestamp: number, locale: 'zh-CN' | 'en-US') {
  const date = new Date(timestamp);
  const now = new Date();

  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }

  return date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
}

export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debouncedValue, setDebouncedValue] = useState(value);

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedValue(value), delayMs);
    return () => window.clearTimeout(timeout);
  }, [delayMs, value]);

  return debouncedValue;
}

export function observeComposerWidth(
  composerElement: HTMLElement,
  setComposerWidth: Dispatch<SetStateAction<number>>,
): () => void {
  let pendingWidth: number | null = null;
  const applyWidth = (width: number) => {
    setComposerWidth((current) => (current === width ? current : width));
  };
  const initialWidth = Math.round(composerElement.getBoundingClientRect().width);
  if (isPaneResizeActive()) {
    pendingWidth = initialWidth;
  } else {
    applyWidth(initialWidth);
  }

  const observer = typeof ResizeObserver === 'undefined'
    ? null
    : new ResizeObserver((entries) => {
        const nextWidth = Math.round(entries[0]?.contentRect.width ?? 0);
        if (isPaneResizeActive()) {
          pendingWidth = nextWidth;
          return;
        }
        pendingWidth = null;
        applyWidth(nextWidth);
      });
  const finishPaneResize = () => {
    if (pendingWidth === null || isPaneResizeActive()) return;
    const nextWidth = pendingWidth;
    pendingWidth = null;
    applyWidth(nextWidth);
  };

  observer?.observe(composerElement);
  window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
  return () => {
    observer?.disconnect();
    window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
  };
}

export function isNearScrollBottom(element: HTMLElement, threshold = CHAT_AUTO_SCROLL_BOTTOM_THRESHOLD) {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

export function extractReactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractReactNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractReactNodeText(props?.children);
  }
  return '';
}

const MAX_PASTED_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_DROPPED_TEXT_BYTES = 2 * 1024 * 1024;

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(blob);
  });
}

function readBlobAsText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read text file'));
    reader.readAsText(blob, 'utf-8');
  });
}

export async function filesToChatAttachments(files: File[]): Promise<DocumentChatAttachment[]> {
  const results: DocumentChatAttachment[] = [];
  for (const file of files) {
    const mime = file.type || '';
    const isImage = mime.startsWith('image/') || /\.(?:png|jpe?g|webp|gif)$/i.test(file.name);
    if (isImage) {
      const dataUrl = file.size <= MAX_PASTED_IMAGE_BYTES ? await readBlobAsDataUrl(file) : undefined;
      results.push({
        id: `paste-img-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        kind: 'image',
        name: file.name || `pasted-image-${Date.now()}.png`,
        mimeType: mime || 'image/png',
        size: file.size,
        dataUrl,
      });
    } else if (file.size <= MAX_DROPPED_TEXT_BYTES) {
      const textContent = await readBlobAsText(file).catch(() => '');
      results.push({
        id: `drop-file-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
        kind: 'file',
        name: file.name || 'attachment.txt',
        mimeType: mime || 'text/plain',
        size: file.size,
        textContent: textContent.slice(0, 80_000),
      });
    }
  }
  return results;
}

export function formatRagStatusBadge(
  status: RagAggregateStatus | undefined,
  l: ReaderChatLocaleText,
): { label: string; tone: 'success' | 'warning' | 'danger' | 'neutral' } {
  switch (status) {
    case 'ready':
      return { label: l('已索引', 'Ready'), tone: 'success' };
    case 'lexical-only':
      return { label: l('仅词法', 'Lexical'), tone: 'success' };
    case 'stale':
      return { label: l('待更新', 'Stale'), tone: 'warning' };
    case 'pending':
      return { label: l('索引中', 'Pending'), tone: 'warning' };
    case 'failed':
      return { label: l('失败', 'Failed'), tone: 'danger' };
    case 'excluded':
      return { label: l('已排除', 'Excluded'), tone: 'neutral' };
    default:
      return { label: l('未索引', 'Unindexed'), tone: 'neutral' };
  }
}
