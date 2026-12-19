import {
  useCallback,
  useEffect,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { useLocaleText } from '../../../i18n/uiLanguage';
import type { RagAggregateStatus } from '../../../services/ragIndexStatus';
import type { DocumentChatAttachment, ModelReasoningEffort } from '../../../types/reader';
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

export const REASONING_EFFORT_LABELS: Record<ModelReasoningEffort, { zh: string; en: string }> = {
  auto: { zh: '自动', en: 'Auto' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '极高', en: 'XHigh' },
  max: { zh: '最高', en: 'Max' },
};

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

const READER_CHAT_ZH_COPY: Record<string, string> = {
  Recent: '最近',
  'Collapse history': '收起历史记录',
  'Untitled Chat': '未命名对话',
  'Delete chat': '删除对话',
  'No chat history yet. Create a new chat to get started.': '还没有问答历史。创建新对话后即可开始。',
  'Resize history sidebar': '调整历史侧栏宽度',
  'New Chat': '新对话',
  'Choose QA model': '选择问答模型',
  'Dock back to sidebar': '停靠回侧边栏',
  'Open as floating window': '弹出为浮动窗口',
  History: '历史记录',
  'Collapse sidebar': '收起侧边栏',
  'Start document chat': '开始文档问答',
  'Ask directly, or attach selected text, images, files, or screenshots first.':
    '可以直接提问，也可以先附加选中文本、图片、文件或截图。',
  Assistant: '助手',
  You: '你',
  'Save as note': '保存为笔记',
  Save: '保存',
  'Generating visual preview...': '正在生成可视化预览...',
  'Thinking...': '正在思考...',
  'Model is replying...': '模型回复中...',
  'Add images': '添加图片',
  'Add files': '添加文件',
  'Capturing...': '截图中...',
  Screenshot: '截图',
  'Quote selection': '引用选中内容',
  'Turn off RAG for this chat': '关闭本次问答 RAG',
  'Turn on RAG for this chat': '开启本次问答 RAG',
  'Turn off HTML preview replies': '关闭 HTML 预览回答',
  'Turn on HTML preview replies': '开启 HTML 预览回答',
  'Reasoning effort': '思考强度',
  'QA reasoning effort': '问答思考强度',
  'More actions': '更多操作',
  'Remove attachment': '移除附件',
  'Ask a question. Press Enter to send and Shift+Enter for a new line.':
    '输入问题。按 Enter 发送，Shift+Enter 换行。',
  'Load document blocks before asking questions for more accurate answers.':
    '先加载文档结构块，可获得更准确的回答。',
  Replying: '回复中',
  Send: '发送',
  'Responses try local RAG first, then fall back to document content.':
    '回答会优先尝试本地 RAG，然后回退到文档内容。',
  'Responses use the document content directly.': '回答会直接使用文档内容。',
  'Load structured blocks first for better answers.': '先加载结构化内容，可获得更好的回答。',
  'Enter to send · Shift+Enter for a new line': 'Enter 发送 · Shift+Enter 换行',
};

function translateReaderChatEnglish(english: string): string | null {
  const mapped = READER_CHAT_ZH_COPY[english];

  if (mapped) {
    return mapped;
  }

  const currentModelPrefix = 'Current model: ';
  if (english.startsWith(currentModelPrefix)) {
    return `当前模型：${english.slice(currentModelPrefix.length)}`;
  }

  const pageMatch = english.match(/^Page (\d+)$/);
  if (pageMatch) {
    return `第 ${pageMatch[1]} 页`;
  }

  return null;
}

export function useReaderChatLocaleText(): ReaderChatLocaleText {
  const rawLocaleText = useLocaleText();
  const locale = rawLocaleText('zh-CN', 'en-US');

  return useCallback(
    (zh: string, en: string) => {
      if (locale === 'en-US') {
        return en;
      }

      return translateReaderChatEnglish(en) ?? zh;
    },
    [locale],
  );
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
