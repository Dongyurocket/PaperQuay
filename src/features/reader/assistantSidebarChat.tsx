import { memo, useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent as ReactClipboardEvent, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import katex from 'katex';
import { createAcademicKatexOptions, preprocessLatexForKatex } from '../../utils/katexConfig';
import {
  ArrowUp,
  Bot,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  Download,
  ExternalLink,
  FilePlus2,
  FileText,
  FolderPlus,
  Globe,
  ImagePlus,
  Loader2,
  MessageSquare,
  MessageSquareText,
  Paperclip,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Plus,
  Quote,
  RotateCcw,
  Search,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useWheelScrollDelegate } from '../../hooks/useWheelScrollDelegate';
import { isImeComposing, useImeSafeTextareaValue } from '../../hooks/useImeSafeTextareaValue';
import { useLocaleText } from '../../i18n/uiLanguage';
import { confirmAction } from '../../ui/confirmHost';
import { ModelPresetPicker } from '../../components/ModelPresetPicker';
import { ReasoningEffortPicker } from '../../components/ReasoningEffortPicker';
import type { LiteratureCategory } from '../../types/library';
import type { RagAggregateStatus } from '../../services/ragIndexStatus';
import type {
  DocumentChatAttachment,
  DocumentChatCitation,
  DocumentChatMessage,
  DocumentChatRenderMode,
  DocumentChatSession,
  ModelReasoningEffort,
  QaModelPreset,
  QaQuickPromptTemplate,
  QaRetrievalMode,
  QaRetrievalStep,
  QaRetrievalTrace,
  QaSessionScopeType,
  QaSessionSearchHit,
  ReaderQaScopeMode,
  SelectedExcerpt,
} from '../../types/reader';
import { cn } from '../../utils/cn';
import { formatFileSize } from '../../utils/files';
import { cleanQaAssistantOutput } from '../../utils/qaOutput';
import { copyTextToClipboard } from '../../utils/clipboard';
import {
  createReaderChatCopyFeedbackController,
  type ReaderChatCopyFeedback,
} from './readerChatCopyFeedback';
import { MarkdownPreview, SectionCard } from './assistantSidebarPrimitives';
import { readerQaStreamStore, type ReaderQaStreamEntry } from './readerAssistantSidebarProps';
import {
  formatQaContextBadge,
  formatQaContextHint,
  getQaContextBadgeTone,
} from './readerQaContext';
import {
  enhanceHtmlFragmentForSandbox,
  findCitationByHref,
  injectCitationLinks,
  selectCitationCapsules,
} from './readerQaCitations';
import { filterQuickTemplates } from './readerQaCommands';

export interface QaScopePaperOption {
  id: string;
  title: string;
  titleZh?: string;
  categoryIds?: string[];
  ragBadge?: RagAggregateStatus;
}

function formatChatSessionTime(timestamp: number, locale: 'zh-CN' | 'en-US') {
  const date = new Date(timestamp);
  const now = new Date();

  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }

  return date.toLocaleDateString(locale, { month: 'numeric', day: 'numeric' });
}

function stripHtmlFences(content: string): string {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);

  if (fenced) {
    return fenced[1].trim();
  }

  const firstFence = trimmed.match(/```(?:html)?\s*([\s\S]*?)```/i);

  if (firstFence && trimmed.replace(firstFence[0], '').trim().length === 0) {
    return firstFence[1].trim();
  }

  return trimmed
    .replace(/^```(?:html)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function findRawHtmlFragmentBounds(content: string): { start: number; end: number } | null {
  const startMatch = content.match(
    /<(div|section|article|main|aside|figure|figcaption|details|summary|svg|table|ul|ol|p|h[1-6])(?=[\s>/]|(?:style|id|role|aria-|data-|class|width|height|viewBox)=)[^>]*>/i,
  );

  if (!startMatch || startMatch.index === undefined) {
    return null;
  }

  const tagName = startMatch[1].toLowerCase();
  const tagPattern = new RegExp(
    `</?${tagName}(?=[\\s>/]|(?:style|id|role|aria-|data-|class|width|height|viewBox)=)[^>]*>`,
    'gi',
  );
  tagPattern.lastIndex = startMatch.index;

  let depth = 0;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(content)) !== null) {
    const tag = match[0];
    const closing = /^<\s*\//.test(tag);
    const selfClosing = /\/\s*>$/.test(tag);

    if (closing) {
      depth -= 1;
    } else if (!selfClosing) {
      depth += 1;
    }

    if (depth <= 0) {
      return {
        start: startMatch.index,
        end: match.index + tag.length,
      };
    }
  }

  return {
    start: startMatch.index,
    end: content.length,
  };
}

type HtmlAnswerSegment =
  | {
      kind: 'markdown';
      content: string;
    }
  | {
      kind: 'html';
      content: string;
    };

function appendMarkdownSegment(segments: HtmlAnswerSegment[], content: string) {
  const trimmed = content.trim();

  if (trimmed) {
    segments.push({ kind: 'markdown', content: trimmed });
  }
}

function appendHtmlSegment(segments: HtmlAnswerSegment[], content: string) {
  const trimmed = normalizeHtmlFragment(content);

  if (trimmed) {
    segments.push({ kind: 'html', content: trimmed });
  }
}

function normalizeHtmlFragment(content: string): string {
  let html = stripHtmlFences(content)
    .replace(/^(?:html|htm)\s*(?=<)/i, '')
    .trim();

  html = html.replace(
    /<(\/?)(div|section|article|main|aside|figure|figcaption|details|summary|svg|table|thead|tbody|tr|td|th|ul|ol|li|p|h[1-6]|span|strong|em|small)(?=(?:style|id|role|aria-|data-|class|width|height|viewBox)=)/gi,
    '<$1$2 ',
  );

  return html;
}

function parseCodeFence(content: string): {
  fenceStart: number;
  contentStart: number;
  contentEnd: number;
  fenceEnd: number;
  language: string;
} | null {
  const fenceMatch = content.match(/```+/);

  if (!fenceMatch || fenceMatch.index === undefined) {
    return null;
  }

  const fence = fenceMatch[0];
  const fenceStart = fenceMatch.index;
  let cursor = fenceStart + fence.length;

  while (content[cursor] === ' ' || content[cursor] === '\t') {
    cursor += 1;
  }

  const languageMatch = content.slice(cursor).match(/^([a-zA-Z0-9_-]+)/);
  const language = (languageMatch?.[1] ?? '').trim().toLowerCase();

  if (languageMatch) {
    cursor += languageMatch[0].length;
  }

  while (content[cursor] === ' ' || content[cursor] === '\t') {
    cursor += 1;
  }

  let contentStart = cursor;
  const newlineMatch = content.slice(cursor).match(/^\r?\n/);

  if (newlineMatch) {
    contentStart = cursor + newlineMatch[0].length;
  }

  const closingIndex = content.indexOf(fence, contentStart);
  const contentEnd = closingIndex >= 0 ? closingIndex : content.length;
  const fenceEnd = closingIndex >= 0 ? closingIndex + fence.length : content.length;

  return {
    fenceStart,
    contentStart,
    contentEnd,
    fenceEnd,
    language,
  };
}

function isHtmlFence(language: string, content: string): boolean {
  if (language === 'html' || language === 'htm') {
    return true;
  }

  if (language) {
    return false;
  }

  return Boolean(findRawHtmlFragmentBounds(content.trim()));
}

function parseHtmlAnswerSegments(content: string): HtmlAnswerSegment[] {
  const segments: HtmlAnswerSegment[] = [];
  let rest = content.trim();

  while (rest) {
    const fence = parseCodeFence(rest);
    const fenceIndex = fence?.fenceStart ?? -1;
    const rawHtmlBounds = findRawHtmlFragmentBounds(rest);
    const rawHtmlIndex = rawHtmlBounds?.start ?? -1;

    if (fence && fenceIndex >= 0 && (rawHtmlIndex < 0 || fenceIndex <= rawHtmlIndex)) {
      appendMarkdownSegment(segments, rest.slice(0, fenceIndex));

      if (isHtmlFence(fence.language, rest.slice(fence.contentStart, fence.contentEnd))) {
        appendHtmlSegment(segments, rest.slice(fence.contentStart, fence.contentEnd));
      } else {
        appendMarkdownSegment(segments, rest.slice(fence.fenceStart, fence.fenceEnd));
      }

      rest = rest.slice(fence.fenceEnd).trimStart();
      continue;
    }

    if (rawHtmlBounds) {
      appendMarkdownSegment(segments, rest.slice(0, rawHtmlBounds.start));
      appendHtmlSegment(segments, rest.slice(rawHtmlBounds.start, rawHtmlBounds.end));
      rest = rest.slice(rawHtmlBounds.end).trimStart();
      continue;
    }

    appendMarkdownSegment(segments, rest);
    break;
  }

  return segments;
}

function containsRenderableHtml(content: string): boolean {
  return parseHtmlAnswerSegments(content).some((segment) => segment.kind === 'html');
}

function shouldRenderHtmlAnswerPreview(content: string): boolean {
  const trimmed = content.trim();

  if (!trimmed) {
    return false;
  }

  return (
    containsRenderableHtml(trimmed) ||
    /```+[ \t]*(?:html|htm)\b/i.test(trimmed) ||
    /```+[ \t]*<(?:div|section|article|main|aside|figure|details|summary|svg|table|ul|ol|p|h[1-6])(?=[\s>/]|(?:style|id|role|aria-|data-|class|width|height|viewBox)=)/i.test(
      trimmed,
    )
  );
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debouncedValue, setDebouncedValue] = useState(value);

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebouncedValue(value), delayMs);
    return () => window.clearTimeout(timeout);
  }, [delayMs, value]);

  return debouncedValue;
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

function useReaderChatLocaleText() {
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

function renderSandboxKatex(latex: string, displayMode: boolean): string {
  try {
    const prepared = preprocessLatexForKatex(latex, { displayMode });
    return katex.renderToString(
      prepared,
      createAcademicKatexOptions({
        displayMode,
        throwOnError: false,
        strict: 'ignore',
        trust: false,
        output: 'mathml',
      }),
    );
  } catch {
    return displayMode ? `$$${latex}$$` : `$${latex}$`;
  }
}

function buildSandboxHtml(fragment: string, citations?: DocumentChatCitation[]): string {
  const normalized = normalizeHtmlFragment(fragment);
  const html = enhanceHtmlFragmentForSandbox(normalized, {
    citations,
    renderMath: renderSandboxKatex,
  });

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;" />
    <style>
      :root {
        color-scheme: light;
        font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        line-height: 1.65;
        color: #0f172a;
        background: transparent;
      }
      * { box-sizing: border-box; }
      html {
        margin: 0;
        padding: 0;
        min-width: 0;
        overflow: hidden;
        background: transparent;
      }
      body {
        margin: 0;
        padding: 0;
        width: 100%;
        min-width: 0;
        overflow: hidden;
        overflow-wrap: break-word;
        word-break: normal;
        background: transparent;
      }
      body > * {
        width: 100% !important;
        max-width: 100% !important;
      }
      body > *:first-child { margin-top: 0 !important; }
      body > *:last-child { margin-bottom: 0 !important; }
      div, section, article, aside, figure, figcaption, details, summary {
        min-width: 0;
      }
      [style*="display:flex"],
      [style*="display: flex"],
      [style*="display:inline-flex"],
      [style*="display: inline-flex"] {
        max-width: 100%;
        min-width: 0;
        flex-wrap: wrap !important;
      }
      [style*="display:flex"] > *,
      [style*="display: flex"] > *,
      [style*="display:inline-flex"] > *,
      [style*="display: inline-flex"] > * {
        min-width: min(100%, 180px);
        max-width: 100%;
      }
      [style*="display:grid"],
      [style*="display: grid"] {
        max-width: 100%;
        min-width: 0;
        grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)) !important;
      }
      h1, h2, h3, h4 { margin: 1.1em 0 0.55em; line-height: 1.25; color: #0f172a; }
      h1 { font-size: 1.35rem; }
      h2 { font-size: 1.15rem; }
      h3 { font-size: 1rem; }
      p, ul, ol, blockquote, table, pre { margin: 0.75em 0; }
      ul, ol { padding-left: 1.35rem; }
      a { color: #0d9488; }
      table { width: 100%; border-collapse: collapse; overflow: hidden; }
      th, td { border: 1px solid #e7e5e4; padding: 8px 10px; vertical-align: top; }
      th { background: #f5f5f4; text-align: left; font-weight: 650; }
      code { border-radius: 6px; background: #f5f5f4; padding: 0.1rem 0.35rem; color: #0f766e; }
      pre {
        max-width: 100%;
        overflow-x: auto;
        border-radius: 14px;
        background: #0f172a;
        padding: 12px;
        color: #e2e8f0;
      }
      pre code { background: transparent; color: inherit; padding: 0; }
      blockquote {
        border-left: 4px solid #99f6e4;
        background: #f0fdfa;
        padding: 10px 12px;
        color: #334155;
      }
      img, svg, canvas, video { max-width: 100%; height: auto; }
      .katex-display { display: block; margin: 0.75em 0; overflow-x: auto; text-align: center; }
      math { font-size: 1.05em; }
      .pq-cite-badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        margin: 0 2px;
        border-radius: 9999px;
        border: 1px solid #99f6e4;
        background: #f0fdfa;
        color: #0f766e;
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        vertical-align: super;
        cursor: pointer;
      }
      .pq-cite-badge:hover {
        background: #ccfbf1;
      }
    </style>
  </head>
  <body>${html}</body>
</html>`;
}

function HtmlAnswerFrame({
  content,
  citations,
  onCitationClick,
}: {
  content: string;
  citations?: DocumentChatCitation[];
  onCitationClick?: (citation: DocumentChatCitation) => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameId = useId();
  const [height, setHeight] = useState(180);
  const debouncedContent = useDebouncedValue(content, 80);
  const srcDoc = useMemo(
    () => buildSandboxHtml(debouncedContent, citations),
    [citations, debouncedContent],
  );

  const attachCitationBridge = useCallback(() => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc) return;
    const handleClick = (event: MouseEvent) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('[data-pq-cite]');
      const label = target?.getAttribute('data-pq-cite');
      if (!label) return;
      event.preventDefault();
      window.postMessage(
        { type: 'paperquay-html-cite-click', frameId, label },
        '*',
      );
    };
    doc.addEventListener('click', handleClick);
    return () => doc.removeEventListener('click', handleClick);
  }, [frameId]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; frameId?: string; label?: string } | null;
      if (!data || data.type !== 'paperquay-html-cite-click' || data.frameId !== frameId || !data.label) {
        return;
      }
      const citation = findCitationByHref(`#cite-${data.label}`, citations);
      if (citation && onCitationClick) {
        onCitationClick(citation);
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [citations, frameId, onCitationClick]);

  const resizeFrame = useCallback(() => {
    const iframe = iframeRef.current;
    const documentElement = iframe?.contentDocument?.documentElement;
    const body = iframe?.contentDocument?.body;

    if (!documentElement || !body) {
      return;
    }

    const nextHeight = Math.ceil(
      Math.max(documentElement.scrollHeight, body.scrollHeight, documentElement.offsetHeight, body.offsetHeight) + 4,
    );

    if (Number.isFinite(nextHeight)) {
      const clampedHeight = Math.max(120, nextHeight);
      setHeight((currentHeight) =>
        Math.abs(currentHeight - clampedHeight) > 2 ? clampedHeight : currentHeight,
      );
    }
  }, []);

  useEffect(() => {
    const firstFrame = window.requestAnimationFrame(resizeFrame);
    const secondFrame = window.setTimeout(resizeFrame, 80);

    return () => {
      window.cancelAnimationFrame(firstFrame);
      window.clearTimeout(secondFrame);
    };
  }, [debouncedContent, resizeFrame]);

  const handleLoad = useCallback(() => {
    resizeFrame();
    attachCitationBridge();
  }, [attachCitationBridge, resizeFrame]);

  return (
    <div className="w-full overflow-x-auto overscroll-x-contain">
      <iframe
        ref={iframeRef}
        title="HTML answer preview"
        sandbox="allow-same-origin"
        scrolling="no"
        srcDoc={srcDoc}
        onLoad={handleLoad}
        className="block w-full border-0 bg-transparent"
        style={{
          height,
          width: '100%',
          overflow: 'hidden',
        }}
      />
    </div>
  );
}

function HtmlAnswerPreview({
  content,
  citations,
  onCitationClick,
}: {
  content: string;
  citations?: DocumentChatCitation[];
  onCitationClick?: (citation: DocumentChatCitation) => void;
}) {
  const l = useReaderChatLocaleText();
  const segments = useMemo(() => parseHtmlAnswerSegments(content), [content]);

  if (segments.length === 0) {
    return (
      <div className="rounded-2xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)] px-3 py-2 text-xs leading-5 text-[var(--pq-accent)]">
        {l('正在生成可视化回答...', 'Generating visual preview...')}
      </div>
    );
  }

  return (
    <div className="w-full min-w-0 space-y-3">
      {segments.map((segment, index) =>
        segment.kind === 'html' ? (
          <HtmlAnswerFrame
            key={`html-${index}`}
            content={segment.content}
            citations={citations}
            onCitationClick={onCitationClick}
          />
        ) : (
          <MarkdownPreview
            key={`markdown-${index}`}
            content={injectCitationLinks(segment.content, citations)}
            className="text-sm leading-7"
          />
        ),
      )}
    </div>
  );
}

const CHAT_COMPOSER_COMPACT_WIDTH = 540;
const CHAT_COMPOSER_ULTRA_COMPACT_WIDTH = 360;
const CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT = 240;
const CHAT_AUTO_SCROLL_BOTTOM_THRESHOLD = 96;

const REASONING_EFFORT_LABELS: Record<ModelReasoningEffort, { zh: string; en: string }> = {
  auto: { zh: '自动', en: 'Auto' },
  low: { zh: '低', en: 'Low' },
  medium: { zh: '中', en: 'Medium' },
  high: { zh: '高', en: 'High' },
  xhigh: { zh: '极高', en: 'XHigh' },
  max: { zh: '最高', en: 'Max' },
};

function isNearScrollBottom(element: HTMLElement, threshold = CHAT_AUTO_SCROLL_BOTTOM_THRESHOLD) {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold;
}

type ReaderChatLocaleText = (zh: string, en: string) => string;

/**
 * Subscribes one chat row to the transient streaming slice for its own message. Completed
 * rows never get that entry, and the store notifies per key, so a delta only re-renders the
 * bubble that is actually streaming.
 */
function useReaderQaStreamEntry(sessionId: string, messageId: string): ReaderQaStreamEntry | null {
  const subscribe = useCallback(
    (listener: () => void) => readerQaStreamStore.subscribe(sessionId, messageId, listener),
    [messageId, sessionId],
  );
  const getSnapshot = useCallback(
    () => readerQaStreamStore.getSnapshot(sessionId, messageId),
    [messageId, sessionId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function extractReactNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractReactNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractReactNodeText(props?.children);
  }
  return '';
}

function CopyableCodeBlock({
  children,
  l,
}: {
  children: ReactNode;
  l: ReaderChatLocaleText;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);

  const handleCopy = async () => {
    const code = extractReactNodeText(children).replace(/\n$/, '');
    if (!code) return;
    const ok = await copyTextToClipboard(code, { preserveWhitespace: true });
    if (ok) {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="group/code relative my-3">
      <pre className="!my-0">{children}</pre>
      <button
        type="button"
        onClick={() => void handleCopy()}
        className={cn(
          'absolute right-2 top-2 inline-flex items-center gap-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] shadow-xs transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
          copied ? 'opacity-100 text-[var(--pq-success)]' : 'opacity-0 focus:opacity-100 group-hover/code:opacity-100',
        )}
        title={l('复制代码', 'Copy code')}
      >
        {copied ? <Check className="h-3 w-3" strokeWidth={2} /> : <Copy className="h-3 w-3" strokeWidth={1.8} />}
        <span>{copied ? l('已复制', 'Copied') : l('复制', 'Copy')}</span>
      </button>
    </div>
  );
}

function InlineCitationBadge({
  citation,
  label,
  l,
  onClick,
  onOpenInNewTab,
  onContext,
}: {
  citation: DocumentChatCitation;
  label: ReactNode;
  l: ReaderChatLocaleText;
  onClick: (citation: DocumentChatCitation) => void;
  onOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onContext?: (citation: DocumentChatCitation) => void;
}) {
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  const handleEnter = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setOpen(true);
  };
  const handleLeave = () => {
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 140);
  };

  const pageLabel =
    citation.pageIndex !== null && citation.pageIndex !== undefined
      ? l(`第 ${citation.pageIndex + 1} 页`, `Page ${citation.pageIndex + 1}`)
      : citation.sourceType;

  return (
    <span
      className="relative inline-block align-baseline"
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        onClick={() => onClick(citation)}
        className="mx-0.5 inline-flex h-[18px] min-w-[18px] -translate-y-[1px] items-center justify-center rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 text-[11px] font-semibold leading-none text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
        aria-label={`Source S${citation.label}`}
      >
        {label}
      </button>
      {open ? (
        <span
          role="tooltip"
          className="absolute bottom-full left-1/2 z-50 mb-1.5 block w-72 -translate-x-1/2 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] p-2.5 text-left text-xs leading-5 text-[var(--pq-text)] shadow-[var(--pq-shadow-float)]"
        >
          <span className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[var(--pq-accent)]">
            <span className="truncate">
              [S{citation.label}] {pageLabel}
            </span>
            {citation.evidenceKind && citation.evidenceKind !== 'text' ? (
              <span className="rounded-full bg-[var(--pq-surface-2)] px-1.5 py-0.5 text-[10px] uppercase text-[var(--pq-text-muted)]">
                {citation.evidenceKind}
              </span>
            ) : null}
          </span>
          {citation.paperTitle ? (
            <span className="mt-0.5 block truncate text-[11px] font-medium text-[var(--pq-text)]">
              {citation.paperTitle}
            </span>
          ) : null}
          {citation.previewText ? (
            <span className="mt-1 line-clamp-3 block text-[11px] leading-4 text-[var(--pq-text-muted)]">
              {citation.previewText}
            </span>
          ) : null}
          <span className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-[var(--pq-border-soft)] pt-1.5">
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setOpen(false);
                onClick(citation);
              }}
              className="rounded-md bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
            >
              {l('定位来源', 'Jump to source')}
            </button>
            {citation.paperId && onOpenInNewTab ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                  onOpenInNewTab(citation);
                }}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--pq-border)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              >
                <ExternalLink className="h-3 w-3" strokeWidth={1.8} />
                {l('新标签打开', 'Open in new tab')}
              </button>
            ) : null}
            {citation.chunkId && onContext ? (
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                  onContext(citation);
                }}
                className="rounded-md border border-[var(--pq-border)] px-2 py-0.5 text-[11px] text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
              >
                {l('上下文', 'Context')}
              </button>
            ) : null}
          </span>
        </span>
      ) : null}
    </span>
  );
}

function ThinkingProcessBlock({
  thinking,
  isThinkingActive,
  thinkingStartedAt,
  thinkingFinishedAt,
  savedDurationMs,
  hasAnswerContent,
  l,
}: {
  thinking: string;
  isThinkingActive: boolean;
  thinkingStartedAt: number | null;
  thinkingFinishedAt: number | null;
  savedDurationMs?: number;
  hasAnswerContent: boolean;
  l: ReaderChatLocaleText;
}) {
  const [manualOverride, setManualOverride] = useState<boolean | null>(null);
  const [liveNow, setLiveNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isThinkingActive) return undefined;
    const interval = window.setInterval(() => setLiveNow(Date.now()), 200);
    return () => window.clearInterval(interval);
  }, [isThinkingActive]);

  if (!thinking.trim()) return null;

  // Auto-open while thinking before answer text begins; auto-collapse once answer text starts.
  const expanded = manualOverride !== null ? manualOverride : isThinkingActive && !hasAnswerContent;
  const elapsedMs =
    savedDurationMs !== undefined
      ? savedDurationMs
      : thinkingStartedAt !== null
        ? Math.max(0, (thinkingFinishedAt ?? (isThinkingActive ? liveNow : thinkingStartedAt)) - thinkingStartedAt)
        : null;
  const durationLabel =
    elapsedMs !== null && elapsedMs > 0 ? `${(elapsedMs / 1000).toFixed(1)}s` : '';

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)]">
      <button
        type="button"
        onClick={() => setManualOverride(!expanded)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
      >
        {isThinkingActive ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" strokeWidth={1.9} />
        ) : (
          <Brain className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
        )}
        <span className="min-w-0 flex-1 truncate">
          {isThinkingActive
            ? l(
                `正在思考${durationLabel ? ` · ${durationLabel}` : '…'}`,
                `Thinking${durationLabel ? ` · ${durationLabel}` : '...'}`,
              )
            : l(
                `思考过程${durationLabel ? `（耗时 ${durationLabel}）` : ''}`,
                `Thinking process${durationLabel ? ` (${durationLabel})` : ''}`,
              )}
        </span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
        )}
      </button>
      {expanded ? (
        <div className="max-h-60 overflow-y-auto border-t border-[var(--pq-border-soft)] px-3 py-2.5 text-xs leading-6 whitespace-pre-wrap text-[var(--pq-text-muted)]">
          {thinking}
        </div>
      ) : null}
    </div>
  );
}

function RetrievalTraceBlock({
  mode,
  round,
  maxRounds,
  steps,
  citations,
  trace,
  loading,
  l,
}: {
  mode: QaRetrievalMode;
  round: number;
  maxRounds: number;
  steps: QaRetrievalStep[];
  citations: DocumentChatCitation[];
  trace: QaRetrievalTrace | null;
  loading: boolean;
  l: ReaderChatLocaleText;
}) {
  const [expanded, setExpanded] = useState(false);
  const activeStep = steps.find((step) => step.status === 'running') ?? steps[steps.length - 1];
  if (mode !== 'adaptive' && !trace && !loading) return null;
  const title = trace?.fallbackReason
    ? trace.fallbackReason === 'tools-unsupported'
      ? l('模型不支持工具调用，已自动回退单轮检索', 'Model does not support tool calling; fell back to single-round retrieval')
      : l('已自动回退单轮检索', 'Fell back to single-round retrieval')
    : loading
      ? l(
          `正在多轮检索 · 第 ${round || 1}/${maxRounds || 4} 轮${activeStep ? ` · ${activeStep.tool}` : ''} · 已收集 ${citations.length} 条证据`,
          `Adaptive retrieving · Round ${round || 1}/${maxRounds || 4}${activeStep ? ` · ${activeStep.tool}` : ''} · ${citations.length} evidence collected`,
        )
      : l(
          `智能多轮检索 · ${trace?.roundsUsed ?? round} 轮 · ${trace?.toolCallCount ?? steps.length} 次调用 · ${trace?.totalEvidenceCount ?? citations.length} 条证据 · ${((trace?.totalDurationMs ?? 0) / 1000).toFixed(1)}s`,
          `Adaptive retrieval · ${trace?.roundsUsed ?? round} rounds · ${trace?.toolCallCount ?? steps.length} calls · ${trace?.totalEvidenceCount ?? citations.length} evidence · ${((trace?.totalDurationMs ?? 0) / 1000).toFixed(1)}s`,
        );

  return (
    <div className="mb-3 overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)]">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
      >
        {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--pq-accent)]" /> : <Search className="h-3.5 w-3.5 text-[var(--pq-accent)]" />}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
      </button>
      {expanded ? (
        <div className="space-y-2 border-t border-[var(--pq-border-soft)] px-3 py-2.5 text-[11px] text-[var(--pq-text-muted)]">
          {steps.map((step) => (
            <div key={`${step.round}:${step.id}`} className="rounded-lg border border-[var(--pq-border-soft)] bg-[var(--pq-surface-1)] px-2 py-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--pq-text)]">R{step.round} · {step.tool}</span>
                <span>{step.hitCount} hits · {step.durationMs}ms</span>
              </div>
              {step.argsPreview ? <div className="mt-1 truncate">{JSON.stringify(step.argsPreview)}</div> : null}
              {step.newCitationIds.length > 0 ? (
                <div className="mt-1 flex flex-wrap gap-1">
                  {step.newCitationIds.map((id) => <span key={id} className="rounded-full bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[var(--pq-accent)]">[{id}]</span>)}
                </div>
              ) : null}
            </div>
          ))}
          {trace?.roundNotes.map((note) => (
            <div key={`note:${note.round}`} className="rounded-lg bg-[var(--pq-surface-1)] px-2 py-1.5">
              <span className="font-medium text-[var(--pq-text)]">R{note.round} · {l('临时草稿', 'Draft note')}</span>
              <div className="mt-1 whitespace-pre-wrap">{note.text}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

interface ChatMessageRowProps {
  message: DocumentChatMessage;
  sessionId: string;
  l: ReaderChatLocaleText;
  locale: 'zh-CN' | 'en-US';
  loading: boolean;
  copyFeedback: ReaderChatCopyFeedback | null;
  activeNoteTitle?: string | null;
  onCopy: (messageId: string, content: string) => void;
  onCitationClick?: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onSaveAssistantMessageAsNote?: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
  onRegenerateMessage?: (messageId: string) => void;
  onEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  onDeleteMessage?: (messageId: string) => void;
  onStreamingContentChange?: () => void;
  retrievalMode?: QaRetrievalMode;
  retrievalRound?: number;
  retrievalMaxRounds?: number;
  retrievalSteps?: QaRetrievalStep[];
  retrievalCitations?: DocumentChatCitation[];
  retrievalTrace?: QaRetrievalTrace | null;
}

/**
 * Memoized so streaming deltas (which only notify the active bubble) never re-render
 * completed history rows. Props are primitives or stable callbacks/objects.
 */
const ChatMessageRow = memo(function ChatMessageRow({
  message,
  sessionId,
  l,
  locale,
  loading,
  copyFeedback,
  activeNoteTitle,
  onCopy,
  onCitationClick,
  onCitationOpenInNewTab,
  onCitationContext,
  onSaveAssistantMessageAsNote,
  onAppendAssistantMessageToNote,
  onRegenerateMessage,
  onEditAndResendMessage,
  onDeleteMessage,
  onStreamingContentChange,
  retrievalMode = 'single',
  retrievalRound = 0,
  retrievalMaxRounds = 0,
  retrievalSteps = [],
  retrievalCitations = [],
  retrievalTrace = null,
}: ChatMessageRowProps) {
  const streamEntry = useReaderQaStreamEntry(sessionId, message.id);
  const isStreaming = streamEntry !== null;
  const assistantMessage = message.role === 'assistant';
  const effectiveContent = assistantMessage && streamEntry ? streamEntry.text : message.content;
  const effectiveThinking = assistantMessage
    ? (streamEntry?.thinking || message.thinking || '')
    : '';
  const citations = (assistantMessage ? streamEntry?.meta.citations : undefined) ?? message.citations;
  const qaContext = (assistantMessage ? streamEntry?.meta.qaContext : undefined) ?? message.qaContext;
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(message.content);
  const editInput = useImeSafeTextareaValue(editDraft, setEditDraft);
  const parsed = useMemo(() => {
    const raw = (
      assistantMessage ? cleanQaAssistantOutput(effectiveContent) : effectiveContent
    ).trim();
    const htmlAnswer = assistantMessage && message.renderMode === 'html';
    const renderHtmlPreview = htmlAnswer && shouldRenderHtmlAnswerPreview(raw);

    return {
      raw,
      htmlAnswer,
      renderHtmlPreview,
      rendered: assistantMessage && !renderHtmlPreview
        ? injectCitationLinks(raw, citations)
        : raw,
    };
  }, [assistantMessage, citations, effectiveContent, message.renderMode]);
  const citationCapsules = useMemo(
    () => selectCitationCapsules(citations ?? [], parsed.raw),
    [citations, parsed.raw],
  );
  const qaContextBadge = assistantMessage ? formatQaContextBadge(qaContext, l) : null;
  const qaContextHint = assistantMessage ? formatQaContextHint(qaContext, l) : null;
  const qaContextBadgeTone = assistantMessage
    ? getQaContextBadgeTone(qaContext)
    : 'neutral';
  const rawMessageContent = parsed.raw;
  const isThinkingActive = Boolean(isStreaming && effectiveThinking && !rawMessageContent);

  useEffect(() => {
    if (isStreaming) {
      onStreamingContentChange?.();
    }
  }, [effectiveContent, effectiveThinking, isStreaming, onStreamingContentChange]);

  const buildSavePayload = (): DocumentChatMessage => ({
    ...message,
    content: rawMessageContent,
    citations,
    qaContext,
    ...(effectiveThinking ? { thinking: effectiveThinking } : {}),
  });

  return (
    <div
      className={cn(
        'pq-msg-in group flex flex-col',
        assistantMessage ? 'items-stretch' : 'items-end',
      )}
    >
      {assistantMessage ? (
        <div className="w-full min-w-0">
          {(isStreaming && retrievalMode === 'adaptive' && retrievalRound > 0) || message.retrievalTrace ? (
            <RetrievalTraceBlock
              mode={message.retrievalTrace?.mode ?? retrievalMode}
              round={retrievalRound || message.retrievalTrace?.roundsUsed || 0}
              maxRounds={retrievalMaxRounds || message.retrievalTrace?.maxRounds || 0}
              steps={message.retrievalTrace?.steps ?? retrievalSteps}
              citations={retrievalCitations.length ? retrievalCitations : citations ?? []}
              trace={message.retrievalTrace ?? retrievalTrace}
              loading={isStreaming && loading && retrievalRound > 0}
              l={l}
            />
          ) : null}
          {effectiveThinking ? (
            <ThinkingProcessBlock
              thinking={effectiveThinking}
              isThinkingActive={isThinkingActive}
              thinkingStartedAt={streamEntry?.thinkingStartedAt ?? null}
              thinkingFinishedAt={streamEntry?.thinkingFinishedAt ?? null}
              savedDurationMs={streamEntry ? undefined : message.thinkingDurationMs}
              hasAnswerContent={Boolean(rawMessageContent)}
              l={l}
            />
          ) : null}

          {parsed.renderHtmlPreview ? (
            rawMessageContent ? (
              <HtmlAnswerPreview
                content={rawMessageContent}
                citations={citations}
                onCitationClick={onCitationClick}
              />
            ) : (
              <div className="text-[15px] leading-7 text-[var(--pq-text-faint)]">
                {loading && !effectiveThinking ? l('正在思考...', 'Thinking...') : ''}
              </div>
            )
          ) : (
            <MarkdownPreview
              content={
                parsed.rendered ||
                (assistantMessage && loading && !effectiveThinking ? l('正在思考...', 'Thinking...') : '')
              }
              cacheNormalization={!isStreaming}
              components={{
                pre: ({ children }) => <CopyableCodeBlock l={l}>{children}</CopyableCodeBlock>,
                a: ({ href, children, ...props }) => {
                  const citation =
                    href && onCitationClick
                      ? findCitationByHref(href, citations)
                      : null;

                  if (citation && onCitationClick) {
                    return (
                      <InlineCitationBadge
                        citation={citation}
                        label={children}
                        l={l}
                        onClick={onCitationClick}
                        onOpenInNewTab={onCitationOpenInNewTab}
                        onContext={onCitationContext}
                      />
                    );
                  }

                  if (href && citations && findCitationByHref(href, citations)) {
                    return <span className="text-[var(--pq-text-faint)]">[{children}]</span>;
                  }

                  return (
                    <a href={href} target="_blank" rel="noreferrer" {...props}>
                      {children}
                    </a>
                  );
                },
              }}
              className={cn(
                'text-[15px] leading-7',
                !rawMessageContent && loading && 'text-[var(--pq-text-faint)]',
              )}
            />
          )}

          {qaContextHint ? (
            <div className="mt-3 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-2 text-xs leading-5 text-[var(--pq-text-muted)]">
              {qaContextHint}
            </div>
          ) : null}

          {assistantMessage && citations && citations.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {citationCapsules.visible.map((citation) => (
                <span
                  key={citation.id}
                  className="inline-flex items-center overflow-hidden rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[11px] text-[var(--pq-accent)]"
                >
                  <button
                    type="button"
                    onClick={() => onCitationClick?.(citation)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                    title={
                      [
                        citation.paperTitle ?? '',
                        citation.pageIndex !== null && citation.pageIndex !== undefined
                          ? l(`第 ${citation.pageIndex + 1} 页`, `Page ${citation.pageIndex + 1}`)
                          : citation.sourceType,
                        citation.previewText ?? '',
                      ]
                        .filter(Boolean)
                        .join('\n')
                    }
                  >
                    <span className="font-semibold">[S{citation.label}]</span>
                    {citation.paperTitle ? (
                      <span className="max-w-[140px] truncate opacity-85">{citation.paperTitle}</span>
                    ) : null}
                  </button>
                  {citation.paperId && onCitationOpenInNewTab ? (
                    <button
                      type="button"
                      onClick={() => onCitationOpenInNewTab(citation)}
                      className="border-l border-[var(--pq-accent-border)] px-2 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                      title={l('在新标签页打开该文献并跳转', 'Open this paper in a new tab and jump to source')}
                    >
                      <ExternalLink className="h-3 w-3" strokeWidth={1.8} />
                    </button>
                  ) : null}
                  {citation.chunkId && onCitationContext ? (
                    <button
                      type="button"
                      onClick={() => onCitationContext(citation)}
                      className="border-l border-[var(--pq-accent-border)] px-2 py-1 transition hover:bg-[var(--pq-accent-bg-hover)]"
                      title={l('查看该切片的前后文', 'Show the context around this chunk')}
                    >
                      {l('上下文', 'Context')}
                    </button>
                  ) : null}
                </span>
              ))}
              {citationCapsules.hiddenCount > 0 ? (
                <span className="inline-flex items-center rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-1 text-[11px] text-[var(--pq-text-muted)]">
                  {l(
                    `+${citationCapsules.hiddenCount} 条已检索`,
                    `+${citationCapsules.hiddenCount} retrieved`,
                  )}
                </span>
              ) : null}
            </div>
          ) : null}

          {message.attachments && message.attachments.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {message.attachments.map((attachment) => {
                const AttachmentIcon =
                  attachment.kind === 'image'
                    ? ImagePlus
                    : attachment.kind === 'screenshot'
                      ? Camera
                      : Paperclip;

                return (
                  <span
                    key={attachment.id}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-1 text-xs text-[var(--pq-text-muted)]"
                  >
                    <AttachmentIcon className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span className="max-w-[180px] truncate">{attachment.name}</span>
                    <span className="text-[var(--pq-text-faint)]">
                      {formatFileSize(attachment.size)}
                    </span>
                  </span>
                );
              })}
            </div>
          ) : null}

          {/* Hover-reveal meta + actions row, below the answer */}
          <div className={cn('mt-2 flex flex-wrap items-center gap-2 text-[11px] text-[var(--pq-text-faint)] transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100', copyFeedback?.messageId === message.id ? 'opacity-100' : 'opacity-0')}>
            {message.modelLabel ? (
              <span className="pq-chip px-2 py-0.5 text-[11px]">
                {message.modelLabel}
              </span>
            ) : null}
            {parsed.htmlAnswer ? (
              <span className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--pq-accent)]">
                HTML
              </span>
            ) : null}
            {qaContextBadge ? (
              <span
                className={cn(
                  'rounded-full px-2 py-0.5 text-[11px]',
                  qaContextBadgeTone === 'success' &&
                    'border border-[color-mix(in_srgb,var(--pq-success)_28%,transparent)] bg-[var(--pq-success-bg)] text-[var(--pq-success)]',
                  qaContextBadgeTone === 'warning' &&
                    'border border-[color-mix(in_srgb,var(--pq-warning)_28%,transparent)] bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]',
                  qaContextBadgeTone === 'neutral' &&
                    'border border-[var(--pq-border)] bg-[var(--pq-surface-2)] text-[var(--pq-text-muted)]',
                )}
              >
                {qaContextBadge}
              </span>
            ) : null}
            <span>{formatChatSessionTime(message.createdAt, locale)}</span>
            {rawMessageContent ? (
              <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1">
                <button
                  type="button"
                  onClick={() => void onCopy(message.id, assistantMessage ? rawMessageContent : message.content)}
                  className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)]"
                  title={l('复制原始内容', 'Copy raw content')}
                  aria-label={l(
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制原始内容',
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy raw content',
                  )}
                >
                  {copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? (
                    <Check className="h-3.5 w-3.5" strokeWidth={2} />
                  ) : (
                    <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
                  )}
                  {l(
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制',
                    copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy',
                  )}
                </button>
                {onRegenerateMessage && !loading ? (
                  <button
                    type="button"
                    onClick={() => onRegenerateMessage(message.id)}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                    title={l('重新生成此条回答', 'Regenerate this answer')}
                  >
                    <RotateCcw className="h-3 w-3" strokeWidth={1.8} />
                    {l('重试', 'Retry')}
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={() => onSaveAssistantMessageAsNote?.(buildSavePayload())}
                  disabled={!onSaveAssistantMessageAsNote}
                  className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)] disabled:cursor-not-allowed disabled:opacity-50"
                  title={l('保存为新笔记', 'Save as new note')}
                >
                  <FilePlus2 className="h-3 w-3" strokeWidth={1.8} />
                  {l('存为笔记', 'Save')}
                </button>
                {onAppendAssistantMessageToNote && activeNoteTitle ? (
                  <button
                    type="button"
                    onClick={() => onAppendAssistantMessageToNote(buildSavePayload())}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]"
                    title={l(`追加到当前笔记：${activeNoteTitle}`, `Append to current note: ${activeNoteTitle}`)}
                  >
                    <FolderPlus className="h-3 w-3" strokeWidth={1.8} />
                    {l('追加笔记', 'Append')}
                  </button>
                ) : null}
                {onDeleteMessage && !loading ? (
                  <button
                    type="button"
                    onClick={() => onDeleteMessage(message.id)}
                    className="inline-flex min-h-6 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--pq-text-muted)] transition hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
                    title={l('删除此轮对话', 'Delete this turn')}
                  >
                    <Trash2 className="h-3 w-3" strokeWidth={1.8} />
                  </button>
                ) : null}
              </div>
            ) : null}
            {copyFeedback?.messageId === message.id && copyFeedback.status === 'error' ? (
              <span role="status" className="basis-full text-[11px] text-[var(--pq-danger)]">
                {l('复制失败，请重试', 'Copy failed. Try again.')}
              </span>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="flex max-w-[85%] flex-col items-end">
          {editing ? (
            <div className="w-full min-w-[260px] rounded-2xl border border-[var(--pq-accent-border)] bg-[var(--pq-surface)] p-3 shadow-sm">
              <textarea
                value={editInput.value}
                onChange={editInput.onChange}
                onCompositionStart={editInput.onCompositionStart}
                onCompositionEnd={editInput.onCompositionEnd}
                onBlur={editInput.onBlur}
                onKeyDown={(event) => {
                  if (isImeComposing(event) || editInput.isComposingRef.current) return;
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    editInput.setValue(message.content);
                    setEditing(false);
                  }
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !loading) {
                    event.preventDefault();
                    const text = event.currentTarget.value.trim();
                    if (!text) return;
                    setEditing(false);
                    onEditAndResendMessage?.(message.id, text);
                  }
                }}
                rows={3}
                className="w-full resize-y rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2.5 py-2 text-sm leading-6 text-[var(--pq-text)] outline-none focus:border-[var(--pq-accent)]"
                autoFocus
              />
              <div className="mt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    editInput.setValue(message.content);
                    setEditing(false);
                  }}
                  className="rounded-lg border border-[var(--pq-border)] px-2.5 py-1 text-xs text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)]"
                >
                  {l('取消', 'Cancel')}
                </button>
                <button
                  type="button"
                  disabled={!editInput.value.trim() || loading}
                  onClick={() => {
                    const trimmed = editInput.value.trim();
                    if (!trimmed) return;
                    setEditing(false);
                    onEditAndResendMessage?.(message.id, trimmed);
                  }}
                  className="pq-button-primary rounded-lg px-3 py-1 text-xs disabled:opacity-50"
                >
                  {l('保存并重发', 'Save & Resend')}
                </button>
              </div>
            </div>
          ) : (
            <div className="pq-chat-bubble-user min-w-0 rounded-2xl px-4 py-2.5 text-[15px] leading-7 text-[var(--pq-text)]">
              <MarkdownPreview content={parsed.rendered} className="text-[15px] leading-7" />
            </div>
          )}

          {message.attachments && message.attachments.length > 0 ? (
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              {message.attachments.map((attachment) => {
                const AttachmentIcon =
                  attachment.kind === 'image'
                    ? ImagePlus
                    : attachment.kind === 'screenshot'
                      ? Camera
                      : Paperclip;

                return (
                  <span
                    key={attachment.id}
                    className="inline-flex items-center gap-2 rounded-full border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-3 py-1 text-xs text-[var(--pq-text-muted)]"
                  >
                    <AttachmentIcon className="h-3.5 w-3.5" strokeWidth={1.8} />
                    <span className="max-w-[180px] truncate">{attachment.name}</span>
                    <span className="text-[var(--pq-text-faint)]">
                      {formatFileSize(attachment.size)}
                    </span>
                  </span>
                );
              })}
            </div>
          ) : null}

          <div className={cn('mt-1 flex max-w-full flex-wrap items-center justify-end gap-1 transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100', copyFeedback?.messageId === message.id ? 'opacity-100' : 'opacity-0')}>
            <span className="px-1 text-[11px] text-[var(--pq-text-faint)]">
              {formatChatSessionTime(message.createdAt, locale)}
            </span>
            {onEditAndResendMessage && !loading && !editing ? (
              <button
                type="button"
                onClick={() => {
                  editInput.setValue(message.content);
                  setEditing(true);
                }}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)]"
                title={l('编辑并重发', 'Edit & resend')}
                aria-label={l('编辑并重发', 'Edit & resend')}
              >
                <Pencil className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            ) : null}
            {rawMessageContent ? (
              <button
                type="button"
                onClick={() => void onCopy(message.id, assistantMessage ? rawMessageContent : message.content)}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--pq-accent)]"
                title={l('复制消息', 'Copy message')}
                aria-label={l(
                  copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? '已复制' : '复制消息',
                  copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? 'Copied' : 'Copy message',
                )}
              >
                {copyFeedback?.messageId === message.id && copyFeedback.status === 'success' ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={2} />
                ) : (
                  <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
                )}
              </button>
            ) : null}
            {onDeleteMessage && !loading ? (
              <button
                type="button"
                onClick={() => onDeleteMessage(message.id)}
                className="pq-icon-button h-6 w-6 rounded-lg text-[var(--pq-text-muted)] hover:bg-[var(--pq-error-bg)] hover:text-[var(--pq-danger)]"
                title={l('删除此轮对话', 'Delete this turn')}
                aria-label={l('删除此轮对话', 'Delete this turn')}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
              </button>
            ) : null}
            {copyFeedback?.messageId === message.id && copyFeedback.status === 'error' ? (
              <span role="status" className="basis-full text-right text-[11px] text-[var(--pq-danger)]">
                {l('复制失败，请重试', 'Copy failed. Try again.')}
              </span>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
});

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

async function filesToChatAttachments(files: File[]): Promise<DocumentChatAttachment[]> {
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

function formatRagStatusBadge(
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

function SelectedPapersScopePopover({
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  onQaScopeChange,
  l,
}: {
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  l: ReaderChatLocaleText;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all');
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return qaScopePaperOptions.filter((paper) => {
      if (
        selectedCategoryId !== 'all' &&
        !(paper.categoryIds ?? []).includes(selectedCategoryId)
      ) {
        return false;
      }
      if (!q) return true;
      return (
        paper.title.toLowerCase().includes(q) ||
        (paper.titleZh?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [qaScopePaperOptions, query, selectedCategoryId]);

  const selectedSet = useMemo(() => new Set(qaScopePaperIds), [qaScopePaperIds]);

  const handleSelectAllFiltered = () => {
    const merged = new Set(qaScopePaperIds);
    for (const paper of filteredOptions) merged.add(paper.id);
    onQaScopeChange('selected', Array.from(merged));
  };

  const handleClearAll = () => {
    onQaScopeChange('selected', []);
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        className={cn(
          'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 transition',
          open
            ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
            : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:border-[var(--pq-border-strong)] hover:text-[var(--pq-text)]',
        )}
      >
        <span>{l(`已选 ${qaScopePaperIds.length} 篇`, `${qaScopePaperIds.length} selected`)}</span>
        <ChevronDown className="h-3 w-3" strokeWidth={1.8} />
      </button>

      {open ? (
        <div className="absolute bottom-7 left-0 z-40 flex max-h-80 w-[320px] max-w-[min(320px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-float)]">
          <div className="space-y-2 border-b border-[var(--pq-border-soft)] p-2.5">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
              <input
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={l('搜索文献标题…', 'Search paper titles...')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
                autoFocus
              />
              {query ? (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="text-[var(--pq-text-faint)] hover:text-[var(--pq-text)]"
                >
                  <X className="h-3 w-3" />
                </button>
              ) : null}
            </div>

            {qaScopeCategories.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <select
                  value={selectedCategoryId}
                  onChange={(event) => setSelectedCategoryId(event.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] text-[var(--pq-text)] outline-none"
                >
                  <option value="all">{l('全部分类', 'All categories')}</option>
                  {qaScopeCategories.map((category) => (
                    <option key={category.id} value={category.id}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-[var(--pq-text-faint)]">
                {l(
                  `共 ${filteredOptions.length} 篇 · 已选 ${qaScopePaperIds.length} 篇`,
                  `${filteredOptions.length} shown · ${qaScopePaperIds.length} selected`,
                )}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAllFiltered}
                  disabled={filteredOptions.length === 0}
                  className="font-medium text-[var(--pq-accent)] hover:underline disabled:opacity-40"
                >
                  {l('全选', 'Select all')}
                </button>
                <button
                  type="button"
                  onClick={handleClearAll}
                  disabled={qaScopePaperIds.length === 0}
                  className="text-[var(--pq-text-muted)] hover:text-[var(--pq-text)] hover:underline disabled:opacity-40"
                >
                  {l('清空', 'Clear')}
                </button>
              </div>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {filteredOptions.length === 0 ? (
              <div className="px-2 py-4 text-center text-xs text-[var(--pq-text-faint)]">
                {qaScopePaperOptions.length === 0
                  ? l('文库里还没有可检索的文献', 'No searchable papers in the library yet')
                  : l('没有匹配的文献', 'No matching papers')}
              </div>
            ) : (
              filteredOptions.map((paper) => {
                const checked = selectedSet.has(paper.id);
                const badge = formatRagStatusBadge(paper.ragBadge, l);
                return (
                  <label
                    key={paper.id}
                    className={cn(
                      'flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 transition',
                      checked ? 'bg-[var(--pq-accent-soft)]/60' : 'hover:bg-[var(--pq-hover)]',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(event) => {
                        const next = event.target.checked
                          ? [...qaScopePaperIds, paper.id]
                          : qaScopePaperIds.filter((id) => id !== paper.id);
                        onQaScopeChange('selected', next);
                      }}
                      className="mt-0.5 shrink-0"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-[var(--pq-text)]" title={paper.title}>
                        {paper.title}
                      </span>
                      {paper.titleZh ? (
                        <span className="block truncate text-[11px] text-[var(--pq-text-faint)]">
                          {paper.titleZh}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium',
                        badge.tone === 'success' && 'bg-[var(--pq-success-bg)] text-[var(--pq-success)]',
                        badge.tone === 'warning' && 'bg-[var(--pq-warning-bg)] text-[var(--pq-warning)]',
                        badge.tone === 'danger' && 'bg-[var(--pq-error-bg)] text-[var(--pq-danger)]',
                        badge.tone === 'neutral' && 'bg-[var(--pq-surface-2)] text-[var(--pq-text-faint)]',
                      )}
                    >
                      {badge.label}
                    </span>
                  </label>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

const AT_DIRECTIVE_HINTS = [
  { token: '@page 1', zh: '注入第 N 页原文（如 @page 3 或 @page 2-4）', en: 'Pin page N text (e.g. @page 3 or @page 2-4)' },
  { token: '@refs', zh: '注入本文参考文献列表', en: 'Pin this paper\'s references section' },
  { token: '@notes', zh: '注入当前文献关联笔记', en: 'Pin notes associated with this paper' },
  { token: '@annotations', zh: '注入当前文献 PDF 批注', en: 'Pin PDF annotations on this paper' },
] as const;

export interface ChatWorkspacePanelProps {
  sessions: DocumentChatSession[];
  globalSessions?: DocumentChatSession[];
  activeSession?: DocumentChatSession | null;
  currentPaperWorkspaceId?: string;
  selectedSessionId: string;
  messages: DocumentChatMessage[];
  input: string;
  loading: boolean;
  error: string;
  hasBlocks: boolean;
  selectedExcerpt: SelectedExcerpt | null;
  attachments: DocumentChatAttachment[];
  qaModelPresets: QaModelPreset[];
  selectedQaPresetId: string;
  qaRagEnabled: boolean;
  qaRetrievalMode: QaRetrievalMode;
  retrievalRound: number;
  retrievalMaxRounds: number;
  retrievalSteps: QaRetrievalStep[];
  retrievalCitations: DocumentChatCitation[];
  retrievalTrace: QaRetrievalTrace | null;
  qaScopeMode: ReaderQaScopeMode;
  qaScopePaperIds: string[];
  qaScopePaperOptions: QaScopePaperOption[];
  qaScopeCategories?: LiteratureCategory[];
  qaQuickTemplates?: QaQuickPromptTemplate[];
  qaAnswerRenderMode: DocumentChatRenderMode;
  qaReasoningEffort: ModelReasoningEffort;
  screenshotLoading: boolean;
  runningSessionIds?: string[];
  assistantDetached?: boolean;
  layoutMode?: 'compact' | 'workspace';
  chatFocusSignal?: number;
  activeNoteTitle?: string | null;
  onInputChange: (value: string) => void;
  onSubmit: (inputOverride?: string, onAccepted?: () => void) => void;
  onStop?: () => void;
  onQaPresetChange: (presetId: string) => void;
  onQaRagEnabledChange: (value: boolean) => void;
  onQaRetrievalModeChange: (value: QaRetrievalMode | null) => void;
  onQaScopeChange: (mode: ReaderQaScopeMode, paperIds: string[]) => void;
  onQaAnswerRenderModeChange: (mode: DocumentChatRenderMode) => void;
  onQaReasoningEffortChange: (reasoningEffort: ModelReasoningEffort) => void;
  onSessionCreate: (scopeType?: QaSessionScopeType) => void;
  onSessionSelect: (sessionId: string, session?: DocumentChatSession) => void;
  onSessionRename?: (sessionId: string, nextTitle: string) => void;
  onSessionDelete: (sessionId: string) => void;
  onSearchSessions?: (query: string, scope: 'paper' | 'global' | 'all') => Promise<QaSessionSearchHit[]>;
  onRefreshSessions?: () => void;
  resolvePaperTitleByWorkspaceId?: (workspaceId: string) => string | null;
  onExportSessionMarkdown?: (sessionId?: string) => void;
  onSaveSessionAsNote?: (sessionId?: string) => void;
  onRegenerateMessage?: (messageId: string) => void;
  onEditAndResendMessage?: (messageId: string, nextContent: string) => void;
  onDeleteMessage?: (messageId: string) => void;
  onAppendSelectedExcerpt: () => void;
  onSelectImageAttachments: () => void;
  onSelectFileAttachments: () => void;
  onAddAttachments?: (attachments: DocumentChatAttachment[]) => void;
  onCaptureScreenshot: () => void;
  onRemoveAttachment: (attachmentId: string) => void;
  onDetachAssistant?: () => void;
  onAttachAssistant?: () => void;
  onCollapseSidebar?: () => void;
  onCitationClick?: (citation: DocumentChatCitation) => void;
  onCitationOpenInNewTab?: (citation: DocumentChatCitation) => void;
  onCitationContext?: (citation: DocumentChatCitation) => void;
  onSaveAssistantMessageAsNote?: (message: DocumentChatMessage) => void;
  onAppendAssistantMessageToNote?: (message: DocumentChatMessage) => void;
}

export function ChatWorkspacePanel({
  sessions,
  globalSessions = [],
  activeSession: activeSessionProp,
  currentPaperWorkspaceId = '',
  selectedSessionId,
  messages,
  input,
  loading,
  error,
  hasBlocks,
  selectedExcerpt,
  attachments,
  qaModelPresets,
  selectedQaPresetId,
  qaRagEnabled,
  qaRetrievalMode,
  retrievalRound,
  retrievalMaxRounds,
  retrievalSteps,
  retrievalCitations,
  retrievalTrace,
  qaScopeMode,
  qaScopePaperIds,
  qaScopePaperOptions,
  qaScopeCategories = [],
  qaQuickTemplates = [],
  qaAnswerRenderMode,
  qaReasoningEffort,
  screenshotLoading,
  runningSessionIds = [],
  assistantDetached = false,
  layoutMode = 'compact',
  chatFocusSignal = 0,
  activeNoteTitle = null,
  onInputChange,
  onSubmit,
  onStop,
  onQaPresetChange,
  onQaRagEnabledChange,
  onQaRetrievalModeChange,
  onQaScopeChange,
  onQaAnswerRenderModeChange,
  onQaReasoningEffortChange,
  onSessionCreate,
  onSessionSelect,
  onSessionRename,
  onSessionDelete,
  onSearchSessions,
  onRefreshSessions,
  resolvePaperTitleByWorkspaceId,
  onExportSessionMarkdown,
  onSaveSessionAsNote,
  onRegenerateMessage,
  onEditAndResendMessage,
  onDeleteMessage,
  onAppendSelectedExcerpt,
  onSelectImageAttachments,
  onSelectFileAttachments,
  onAddAttachments,
  onCaptureScreenshot,
  onRemoveAttachment,
  onDetachAssistant,
  onAttachAssistant,
  onCollapseSidebar,
  onCitationClick,
  onCitationOpenInNewTab,
  onCitationContext,
  onSaveAssistantMessageAsNote,
  onAppendAssistantMessageToNote,
}: ChatWorkspacePanelProps) {
  const l = useReaderChatLocaleText();
  const locale = l('zh-CN', 'en-US') as 'zh-CN' | 'en-US';
  const panelRef = useRef<HTMLDivElement | null>(null);
  const historyRootRef = useRef<HTMLDivElement | null>(null);
  const historyPopoverRef = useRef<HTMLDivElement | null>(null);
  const historyButtonRef = useRef<HTMLButtonElement | null>(null);
  const chatRootRef = useRef<HTMLDivElement | null>(null);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  const messageEndRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compactActionsMenuRef = useRef<HTMLDivElement | null>(null);
  const shouldStickToBottomRef = useRef(true);
  const previousLastMessageIdRef = useRef<string | null>(null);
  const composerInput = useImeSafeTextareaValue(input, onInputChange);
  const handleHistoryWheelCapture = useWheelScrollDelegate({ rootRef: historyRootRef });
  const handleChatWheelCapture = useWheelScrollDelegate({ rootRef: chatRootRef });
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScopeTab, setHistoryScopeTab] = useState<'paper' | 'global' | 'all'>('paper');
  const [historySearchQuery, setHistorySearchQuery] = useState('');
  const [historySearchHits, setHistorySearchHits] = useState<QaSessionSearchHit[] | null>(null);
  const [historySearching, setHistorySearching] = useState(false);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [composerWidth, setComposerWidth] = useState(0);
  const [compactActionsOpen, setCompactActionsOpen] = useState(false);
  const [dragOverComposer, setDragOverComposer] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<ReaderChatCopyFeedback | null>(null);
  const copyFeedbackControllerRef = useRef<ReturnType<typeof createReaderChatCopyFeedbackController> | null>(null);
  if (!copyFeedbackControllerRef.current) {
    copyFeedbackControllerRef.current = createReaderChatCopyFeedbackController(setCopyFeedback);
  }
  const activePreset =
    qaModelPresets.find((preset) => preset.id === selectedQaPresetId) ?? qaModelPresets[0] ?? null;
  const runningSessionIdSet = useMemo(() => new Set(runningSessionIds), [runningSessionIds]);
  const workspaceMode = layoutMode === 'workspace';
  const orderedPaperSessions = useMemo(
    () => [...sessions].sort((left, right) => right.updatedAt - left.updatedAt),
    [sessions],
  );
  const orderedGlobalSessions = useMemo(
    () => [...globalSessions].sort((left, right) => right.updatedAt - left.updatedAt),
    [globalSessions],
  );
  const orderedSessions = useMemo(() => {
    if (historyScopeTab === 'global') return orderedGlobalSessions;
    if (historyScopeTab === 'all') {
      const merged = new Map<string, DocumentChatSession>();
      for (const item of orderedPaperSessions) merged.set(item.id, item);
      for (const item of orderedGlobalSessions) merged.set(item.id, item);
      return [...merged.values()].sort((left, right) => right.updatedAt - left.updatedAt);
    }
    return orderedPaperSessions;
  }, [historyScopeTab, orderedGlobalSessions, orderedPaperSessions]);
  const activeSession =
    activeSessionProp ??
    orderedPaperSessions.find((session) => session.id === selectedSessionId) ??
    orderedGlobalSessions.find((session) => session.id === selectedSessionId) ??
    orderedPaperSessions[0] ??
    orderedGlobalSessions[0] ??
    null;
  const isActiveGlobalSession = activeSession?.scopeType === 'global';
  const isActiveExternalPaperSession = Boolean(
    activeSession &&
      activeSession.scopeType !== 'global' &&
      activeSession.workspaceId &&
      currentPaperWorkspaceId &&
      activeSession.workspaceId !== currentPaperWorkspaceId,
  );
  const debouncedHistoryQuery = useDebouncedValue(historySearchQuery.trim(), 180);

  useEffect(() => {
    if (!historyOpen) return;
    onRefreshSessions?.();
  }, [historyOpen, onRefreshSessions]);

  useEffect(() => {
    if (!historyOpen) return undefined;
    if (!debouncedHistoryQuery) {
      setHistorySearchHits(null);
      setHistorySearching(false);
      return undefined;
    }

    let cancelled = false;
    setHistorySearching(true);
    const run = onSearchSessions
      ? onSearchSessions(debouncedHistoryQuery, historyScopeTab)
      : Promise.resolve(
          orderedSessions
            .map((session): QaSessionSearchHit | null => {
              const lower = debouncedHistoryQuery.toLowerCase();
              const titleMatch = session.title.toLowerCase().includes(lower);
              const matchedMsg = session.messages.find((msg) => msg.content.toLowerCase().includes(lower));
              if (!titleMatch && !matchedMsg) return null;
              return {
                session,
                matchedIn: titleMatch && matchedMsg ? 'both' : titleMatch ? 'title' : 'message',
                matchedMessageId: matchedMsg?.id ?? null,
                matchedSnippet: matchedMsg ? matchedMsg.content.slice(0, 140) : null,
                messageCount: session.messageCount ?? session.messages.length,
              };
            })
            .filter((item): item is QaSessionSearchHit => Boolean(item)),
        );

    void run
      .then((hits) => {
        if (!cancelled) {
          setHistorySearchHits(hits);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHistorySearchHits([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setHistorySearching(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [debouncedHistoryQuery, historyOpen, historyScopeTab, onSearchSessions, orderedSessions]);
  const selectedSessionRunning = Boolean(
    activeSession && runningSessionIdSet.has(activeSession.id),
  );
  const matchingQuickTemplates = useMemo(
    () => filterQuickTemplates(composerInput.value, qaQuickTemplates),
    [composerInput.value, qaQuickTemplates],
  );
  const matchingAtDirectives = useMemo(() => {
    const match = composerInput.value.match(/(?:^|\s)(@[a-zA-Z0-9]*)$/);
    if (!match) return [];
    const prefix = match[1].toLowerCase();
    return AT_DIRECTIVE_HINTS.filter((item) => item.token.toLowerCase().startsWith(prefix));
  }, [composerInput.value]);

  useEffect(() => {
    if (chatFocusSignal > 0) {
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    }
  }, [chatFocusSignal]);

  const handleCopyMessage = useCallback(async (messageId: string, content: string) => {
    const controller = copyFeedbackControllerRef.current;
    if (!controller || !content.trim()) return;
    const requestId = controller.begin();

    try {
      const copied = await copyTextToClipboard(content, { preserveWhitespace: true });
      controller.resolve(requestId, {
        messageId,
        status: copied ? 'success' : 'error',
      });
    } catch {
      controller.resolve(requestId, { messageId, status: 'error' });
    }
  }, []);

  const handlePaste = useCallback(
    async (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
      if (!onAddAttachments) return;
      const items = Array.from(event.clipboardData?.items ?? []);
      const imageFiles: File[] = [];
      for (const item of items) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
      if (imageFiles.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const nextAttachments = await filesToChatAttachments(imageFiles);
      if (nextAttachments.length > 0) {
        onAddAttachments(nextAttachments);
      }
    },
    [onAddAttachments],
  );

  const handleDragOver = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      if (!onAddAttachments) return;
      if (Array.from(event.dataTransfer?.types ?? []).includes('Files')) {
        event.preventDefault();
        event.stopPropagation();
        setDragOverComposer(true);
      }
    },
    [onAddAttachments],
  );

  const handleDragLeave = useCallback(() => {
    setDragOverComposer(false);
  }, []);

  const handleDrop = useCallback(
    async (event: ReactDragEvent<HTMLDivElement>) => {
      setDragOverComposer(false);
      if (!onAddAttachments) return;
      const droppedFiles = Array.from(event.dataTransfer?.files ?? []);
      if (droppedFiles.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const nextAttachments = await filesToChatAttachments(droppedFiles);
      if (nextAttachments.length > 0) {
        onAddAttachments(nextAttachments);
      }
    },
    [onAddAttachments],
  );

  const handleRequestDeleteSession = useCallback(
    async (session: DocumentChatSession) => {
      const msgCount = session.messageCount ?? session.messages.length;
      if (msgCount > 0) {
        const confirmed = await confirmAction({
          title: l('删除此对话？', 'Delete this chat?'),
          description: l(
            `将永久删除「${session.title || '未命名对话'}」中的 ${msgCount} 条消息，此操作无法撤销。`,
            `This permanently removes ${msgCount} message(s) in "${session.title || 'Untitled Chat'}".`,
          ),
          confirmLabel: l('删除', 'Delete'),
          cancelLabel: l('取消', 'Cancel'),
          danger: true,
        });
        if (!confirmed) return;
      }
      onSessionDelete(session.id);
      setHistorySearchHits((current) =>
        current ? current.filter((hit) => hit.session.id !== session.id) : current,
      );
    },
    [l, onSessionDelete],
  );

  const commitSessionRename = useCallback(
    (sessionId: string) => {
      const trimmed = renameDraft.trim();
      setRenamingSessionId(null);
      if (trimmed && onSessionRename) {
        onSessionRename(sessionId, trimmed);
        setHistorySearchHits((current) =>
          current
            ? current.map((hit) =>
                hit.session.id === sessionId
                  ? { ...hit, session: { ...hit.session, title: trimmed } }
                  : hit,
              )
            : current,
        );
      }
    },
    [onSessionRename, renameDraft],
  );

  // The streaming bubble grows outside React state; keep the pre-refactor auto-scroll behavior.
  const handleStreamingContentChange = useCallback(() => {
    const scrollElement = chatScrollRef.current;

    if (!scrollElement) {
      return;
    }

    if (!shouldStickToBottomRef.current && !isNearScrollBottom(scrollElement)) {
      return;
    }

    shouldStickToBottomRef.current = true;
    window.requestAnimationFrame(() => {
      const nextScrollElement = chatScrollRef.current;

      if (
        !nextScrollElement ||
        (!shouldStickToBottomRef.current && !isNearScrollBottom(nextScrollElement))
      ) {
        return;
      }

      nextScrollElement.scrollTop = nextScrollElement.scrollHeight;
    });
  }, []);
  const streamingAssistantMessage =
    selectedSessionRunning && messages[messages.length - 1]?.role === 'assistant';
  const handleCreateSessionClick = useCallback(
    (scopeType?: QaSessionScopeType) => {
      onSessionCreate(scopeType);
      setHistoryOpen(false);
      window.requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [onSessionCreate],
  );
  const suggestionPrompts = [
    l('用三点总结这篇论文的核心贡献。', 'Summarize the core contributions of this paper in three points.'),
    l('这个方法相比基线模型有哪些优势？', 'What advantages does this method have over the baseline models?'),
    l('解释实验设置和最重要的结果。', 'Explain the experimental setup and the most important results.'),
  ];
  const canSubmit = composerInput.value.trim().length > 0 && !selectedSessionRunning;
  const composerActions = [
    {
      key: 'image',
      icon: ImagePlus,
      label: l('添加图片', 'Add images'),
      onClick: onSelectImageAttachments,
      disabled: false,
    },
    {
      key: 'file',
      icon: Paperclip,
      label: l('添加文件', 'Add files'),
      onClick: onSelectFileAttachments,
      disabled: false,
    },
    {
      key: 'screenshot',
      icon: Camera,
      label: screenshotLoading ? l('截图中...', 'Capturing...') : l('截图', 'Screenshot'),
      onClick: onCaptureScreenshot,
      disabled: screenshotLoading,
    },
    {
      key: 'quote',
      icon: Quote,
      label: l('引用选中内容', 'Quote selection'),
      onClick: onAppendSelectedExcerpt,
      disabled: !selectedExcerpt,
    },
  ] as const;
  const qaModeActions = [
    {
      key: 'rag',
      icon: Database,
      label: qaRagEnabled
        ? l('关闭本次问答 RAG', 'Turn off RAG for this chat')
        : l('开启本次问答 RAG', 'Turn on RAG for this chat'),
      onClick: () => onQaRagEnabledChange(!qaRagEnabled),
      active: qaRagEnabled,
    },
    {
      key: 'html',
      icon: Code2,
      label: qaAnswerRenderMode === 'html'
        ? l('关闭 HTML 预览回答', 'Turn off HTML preview replies')
        : l('开启 HTML 预览回答', 'Turn on HTML preview replies'),
      onClick: () => onQaAnswerRenderModeChange(qaAnswerRenderMode === 'html' ? 'markdown' : 'html'),
      active: qaAnswerRenderMode === 'html',
    },
  ] as const;
  const compactComposer = composerWidth > 0 && composerWidth <= CHAT_COMPOSER_COMPACT_WIDTH;
  const ultraCompactComposer =
    composerWidth > 0 && composerWidth <= CHAT_COMPOSER_ULTRA_COMPACT_WIDTH;
  const reasoningAction = {
    key: 'reasoning',
    icon: Bot,
    label: `${l('思考强度', 'Reasoning effort')}: ${l(
      REASONING_EFFORT_LABELS[qaReasoningEffort]?.zh ?? '自动',
      REASONING_EFFORT_LABELS[qaReasoningEffort]?.en ?? 'Auto',
    )}`,
    onClick: () => {
      const order: ModelReasoningEffort[] = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
      const currentIndex = order.indexOf(qaReasoningEffort);
      onQaReasoningEffortChange(order[(currentIndex + 1) % order.length] ?? 'auto');
    },
    active: qaReasoningEffort !== 'auto',
  } as const;
  const primaryComposerActions = ultraCompactComposer
    ? []
    : compactComposer
    ? composerActions.filter((action) => action.key === 'image' || action.key === 'file')
    : composerActions;
  const secondaryComposerActions = ultraCompactComposer
    ? composerActions
    : compactComposer
    ? composerActions.filter((action) => action.key !== 'image' && action.key !== 'file')
    : [];

  useEffect(() => {
    const controller = copyFeedbackControllerRef.current;
    controller?.reset();
    return () => controller?.invalidate();
  }, [selectedSessionId]);

  useEffect(() => {
    const scrollElement = chatScrollRef.current;

    if (!scrollElement) {
      return;
    }

    const lastMessageId = messages[messages.length - 1]?.id ?? null;
    const lastMessageChanged = previousLastMessageIdRef.current !== lastMessageId;

    previousLastMessageIdRef.current = lastMessageId;

    if (lastMessageChanged) {
      shouldStickToBottomRef.current = true;
    }

    if (!shouldStickToBottomRef.current && !isNearScrollBottom(scrollElement)) {
      return;
    }

    shouldStickToBottomRef.current = true;
    window.requestAnimationFrame(() => {
      const nextScrollElement = chatScrollRef.current;

      if (!nextScrollElement || (!shouldStickToBottomRef.current && !isNearScrollBottom(nextScrollElement))) {
        return;
      }

      nextScrollElement.scrollTop = nextScrollElement.scrollHeight;
    });
  }, [loading, messages]);

  useEffect(() => {
    const composerElement = composerRef.current;

    if (!composerElement) {
      return undefined;
    }

    setComposerWidth(Math.round(composerElement.getBoundingClientRect().width));

    if (typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    const observer = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect.width ?? 0);
      setComposerWidth(nextWidth);
    });

    observer.observe(composerElement);

    return () => {
      observer.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!compactComposer) {
      setCompactActionsOpen(false);
    }
  }, [compactComposer]);

  useEffect(() => {
    if (!compactActionsOpen) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;

      if (target && compactActionsMenuRef.current?.contains(target)) {
        return;
      }

      setCompactActionsOpen(false);
    };

    window.addEventListener('pointerdown', handlePointerDown);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [compactActionsOpen]);

  useLayoutEffect(() => {
    const textareaElement = textareaRef.current;

    if (!textareaElement) {
      return;
    }

    if (composerInput.isComposingRef.current) return;
    const scrollTop = textareaElement.scrollTop;
    textareaElement.style.height = 'auto';
    textareaElement.style.height = `${Math.min(
      textareaElement.scrollHeight,
      CHAT_COMPOSER_MAX_TEXTAREA_HEIGHT,
    )}px`;
    textareaElement.scrollTop = scrollTop;
  }, [composerWidth, composerInput.value, composerInput.isComposingRef]);

  useEffect(() => {
    if (!historyOpen) {
      return undefined;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;

      if (
        target &&
        (historyPopoverRef.current?.contains(target) ||
          historyButtonRef.current?.contains(target))
      ) {
        return;
      }

      setHistoryOpen(false);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setHistoryOpen(false);
      }
    };

    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [historyOpen]);

  return (
    <div
      ref={panelRef}
      className={cn(
        'pq-chat-workspace paperquay-assistant relative flex h-full min-h-0 overflow-hidden bg-transparent',
        workspaceMode && 'min-h-[520px]',
      )}
    >
      <div
        ref={chatRootRef}
        onWheelCapture={handleChatWheelCapture}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <div className="pq-toolbar px-3 py-3 sm:px-4">
          <div
            className={cn(
              'grid min-h-10 items-center gap-2 sm:gap-3',
              workspaceMode
                ? 'grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto]'
                : 'grid-cols-[minmax(0,1fr)_auto]',
            )}
          >
            <div className={cn('min-w-0 pr-1', !workspaceMode && 'hidden')}>
              <div className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[var(--pq-text-faint)]">
                {l('会话', 'SESSION')}
              </div>
              <div className="mt-1 truncate text-sm font-semibold text-[var(--pq-text)]">
                {activeSession?.title || l('新会话', 'New Chat')}
              </div>
            </div>

            <ModelPresetPicker
              l={l}
              presets={qaModelPresets}
              selectedPresetId={selectedQaPresetId}
              onChange={onQaPresetChange}
              title={l('选择问答模型', 'Choose QA model')}
              className="min-w-0"
              pill
            />

            <div className="flex min-w-0 shrink-0 items-center justify-end gap-1.5 sm:gap-2">
              {messages.length > 0 && onExportSessionMarkdown ? (
                <button
                  type="button"
                  onClick={() => onExportSessionMarkdown(selectedSessionId)}
                  title={l('导出整段对话为 Markdown', 'Export chat as Markdown')}
                  aria-label={l('导出整段对话为 Markdown', 'Export chat as Markdown')}
                  className="pq-icon-button h-8 w-8"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {messages.length > 0 && onSaveSessionAsNote ? (
                <button
                  type="button"
                  onClick={() => onSaveSessionAsNote(selectedSessionId)}
                  title={l('将整段对话存为笔记', 'Save full chat as note')}
                  aria-label={l('将整段对话存为笔记', 'Save full chat as note')}
                  className="pq-icon-button h-8 w-8"
                >
                  <FilePlus2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {assistantDetached && onAttachAssistant ? (
                <button
                  type="button"
                  onClick={onAttachAssistant}
                  title={l('停靠回侧边栏', 'Dock back to sidebar')}
                  aria-label={l('停靠回侧边栏', 'Dock back to sidebar')}
                  className="pq-icon-button h-8 w-8"
                >
                  <PanelRightOpen className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              {!assistantDetached && onDetachAssistant ? (
                <button
                  type="button"
                  onClick={onDetachAssistant}
                  title={l('弹出为浮动窗口', 'Open as floating window')}
                  aria-label={l('弹出为浮动窗口', 'Open as floating window')}
                  className="pq-icon-button h-8 w-8"
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
              <button
                ref={historyButtonRef}
                type="button"
                onClick={() =>
                  setHistoryOpen((open) => {
                    const nextOpen = !open;
                    if (nextOpen) {
                      setHistoryScopeTab(isActiveGlobalSession ? 'global' : 'paper');
                    }
                    return nextOpen;
                  })
                }
                title={l('历史记录', 'History')}
                aria-label={l('历史记录', 'History')}
                aria-expanded={historyOpen}
                className={cn(
                  'pq-icon-button h-8 w-8',
                  historyOpen && '!bg-[var(--pq-accent-soft)] !text-[var(--pq-accent)]',
                )}
              >
                <MessageSquareText className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
              <button
                type="button"
                onClick={() => handleCreateSessionClick()}
                title={l('新建会话', 'New Chat')}
                aria-label={l('新建会话', 'New Chat')}
                className="pq-icon-button h-8 w-8 shrink-0 !text-[var(--pq-accent)] hover:!bg-[var(--pq-accent-soft)] hover:!text-[var(--pq-accent-hover)]"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
              {onCollapseSidebar ? (
                <button
                  type="button"
                  onClick={onCollapseSidebar}
                  title={l('收起侧边栏', 'Collapse sidebar')}
                  aria-label={l('收起侧边栏', 'Collapse sidebar')}
                  className="pq-icon-button h-8 w-8"
                >
                  <PanelRightClose className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              ) : null}
            </div>
          </div>
        </div>

        {isActiveGlobalSession ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-accent-soft)]/50 px-3.5 py-1.5 text-[11px] text-[var(--pq-accent)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <Globe className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="truncate font-medium">
                {l(
                  '跨文献全局会话 · 切换任意论文均可继续查看与续聊',
                  'Cross-paper global chat · available across all open papers',
                )}
              </span>
            </div>
          </div>
        ) : isActiveExternalPaperSession && activeSession?.workspaceId ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-surface-2)] px-3.5 py-1.5 text-[11px] text-[var(--pq-text-muted)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.8} />
              <span className="truncate">
                {l(
                  `跨会话查看：${resolvePaperTitleByWorkspaceId?.(activeSession.workspaceId) ?? activeSession.workspaceId}`,
                  `Viewing session from: ${resolvePaperTitleByWorkspaceId?.(activeSession.workspaceId) ?? activeSession.workspaceId}`,
                )}
              </span>
            </div>
          </div>
        ) : null}

        <div
          ref={chatScrollRef}
          data-wheel-scroll-target
          onScroll={(event) => {
            shouldStickToBottomRef.current = isNearScrollBottom(event.currentTarget);
          }}
          onWheelCapture={(event) => {
            if (event.deltaY < 0) {
              shouldStickToBottomRef.current = false;
            }
          }}
          className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain bg-transparent px-4 py-6 sm:px-5"
        >
          {messages.length === 0 ? (
            <div className="flex min-h-full items-center justify-center">
              <div className="pq-msg-in mx-auto w-full max-w-md text-center">
                <span className="mx-auto inline-flex h-14 w-14 items-center justify-center rounded-2xl bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]">
                  <MessageSquareText className="h-6 w-6" strokeWidth={1.8} />
                </span>
                <h2 className="mt-5 text-xl font-semibold tracking-tight text-[var(--pq-text)]">
                  {l('开始文档问答', 'Start document chat')}
                </h2>
                <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-[var(--pq-text-muted)]">
                  {l(
                    '可以直接提问、粘贴图片或拖入文件；输入 `/` 调用快捷模板，输入 `@page N` / `@refs` / `@notes` 注入定向上下文。',
                    'Ask directly, paste images, or drop files. Type `/` for quick templates or `@page N` / `@refs` / `@notes` to pin context.',
                  )}
                </p>

                {qaQuickTemplates.length > 0 ? (
                  <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                    {qaQuickTemplates.slice(0, 6).map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => {
                          composerInput.setValue(tpl.command);
                          window.requestAnimationFrame(() => textareaRef.current?.focus());
                        }}
                        title={tpl.prompt}
                        className="rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                      >
                        <span className="font-mono">{tpl.command}</span>
                        <span className="ml-1 opacity-80">{tpl.label}</span>
                      </button>
                    ))}
                  </div>
                ) : null}

                <div className="mt-5 grid gap-2.5 text-left sm:grid-cols-2">
                  {suggestionPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      onClick={() => composerInput.setValue(prompt)}
                      className="group/sg flex h-full items-start gap-2.5 rounded-xl border border-[var(--pq-border)] bg-[var(--pq-surface-1)] px-3.5 py-3 text-left text-sm leading-6 text-[var(--pq-text-muted)] transition hover:border-[var(--pq-accent-border)] hover:bg-[var(--pq-accent-soft)] hover:text-[var(--pq-text)]"
                    >
                      <Sparkles
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--pq-text-faint)] transition group-hover/sg:text-[var(--pq-accent)]"
                        strokeWidth={1.8}
                      />
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-6">
              {messages.map((message) => (
                <ChatMessageRow
                  key={message.id}
                  message={message}
                  sessionId={selectedSessionId}
                  l={l}
                  locale={locale}
                  loading={loading}
                  copyFeedback={copyFeedback?.messageId === message.id ? copyFeedback : null}
                  activeNoteTitle={activeNoteTitle}
                  onCopy={handleCopyMessage}
                  onCitationClick={onCitationClick}
                  onCitationOpenInNewTab={onCitationOpenInNewTab}
                  onCitationContext={onCitationContext}
                  onSaveAssistantMessageAsNote={onSaveAssistantMessageAsNote}
                  onAppendAssistantMessageToNote={onAppendAssistantMessageToNote}
                  onRegenerateMessage={onRegenerateMessage}
                  onEditAndResendMessage={onEditAndResendMessage}
                  onDeleteMessage={onDeleteMessage}
                  onStreamingContentChange={handleStreamingContentChange}
                  retrievalMode={qaRetrievalMode}
                  retrievalRound={retrievalRound}
                  retrievalMaxRounds={retrievalMaxRounds}
                  retrievalSteps={retrievalSteps}
                  retrievalCitations={retrievalCitations}
                  retrievalTrace={retrievalTrace}
                />
              ))}

              {loading && !streamingAssistantMessage ? (
                <div className="pq-msg-in flex items-center gap-2 text-[15px] text-[var(--pq-text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--pq-accent)]" strokeWidth={1.9} />
                  <span>
                    {activePreset
                      ? l(`${activePreset.label} 回复中…`, `${activePreset.label} is replying…`)
                      : l('模型回复中…', 'Model is replying…')}
                  </span>
                </div>
              ) : null}

              <div ref={messageEndRef} />
            </div>
          )}

          {error ? (
            <div className="mt-4 rounded-2xl border border-[color-mix(in_srgb,var(--pq-danger)_28%,transparent)] bg-[var(--pq-error-bg)] px-4 py-3 text-sm text-[var(--pq-danger)]">
              {error}
            </div>
          ) : null}
        </div>

        <div className="border-t border-[var(--pq-border-soft)] bg-transparent px-4 pb-4 pt-3 sm:px-5">
          <div className="mx-auto w-full max-w-3xl">
          {attachments.length > 0 ? (
            <div className="mb-3 flex flex-wrap gap-2">
              {attachments.map((attachment) => {
                const AttachmentIcon =
                  attachment.kind === 'image'
                    ? ImagePlus
                    : attachment.kind === 'screenshot'
                      ? Camera
                      : Paperclip;

                return (
                  <div
                    key={attachment.id}
                    className="pq-card group inline-flex items-center gap-3 rounded-xl px-3 py-2 text-xs text-[var(--pq-text-muted)]"
                  >
                    {attachment.dataUrl &&
                    (attachment.kind === 'image' || attachment.kind === 'screenshot') ? (
                      <img
                        src={attachment.dataUrl}
                        alt={attachment.name}
                        className="h-10 w-10 rounded-xl border border-[var(--pq-border)] object-cover"
                      />
                    ) : (
                      <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]">
                        <AttachmentIcon className="h-4 w-4" strokeWidth={1.8} />
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="max-w-[180px] truncate font-medium text-[var(--pq-text)]">
                        {attachment.name}
                      </div>
                      <div className="mt-0.5 text-[11px] text-[var(--pq-text-faint)]">
                        {formatFileSize(attachment.size)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(attachment.id)}
                      className="pq-icon-button h-7 w-7 rounded-lg"
                      aria-label={l('移除附件', 'Remove attachment')}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : null}

          <div
            ref={composerRef}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={(event) => void handleDrop(event)}
            className={cn(
              'pq-chat-composer pq-assistant-composer relative p-3 transition',
              dragOverComposer && 'ring-2 ring-[var(--pq-accent)] bg-[var(--pq-accent-soft)]/30',
            )}
          >
            {matchingQuickTemplates.length > 0 ? (
              <div className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-h-56 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
                  {l('快捷模板', 'Quick Templates')}
                </div>
                {matchingQuickTemplates.map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      composerInput.setValue(`${tpl.command} `);
                      window.requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--pq-hover)]"
                  >
                    <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">
                      {tpl.command}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[var(--pq-text)]">{tpl.label}</span>
                  </button>
                ))}
              </div>
            ) : matchingAtDirectives.length > 0 ? (
              <div className="pq-card absolute bottom-full left-0 right-0 z-40 mb-2 max-h-48 overflow-y-auto p-1.5 shadow-[var(--pq-shadow-float)]">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--pq-text-faint)]">
                  {l('定向注入上下文', 'Pin Direct Context')}
                </div>
                {matchingAtDirectives.map((item) => (
                  <button
                    key={item.token}
                    type="button"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      const nextVal = composerInput.value.replace(/(^|\s)@[a-zA-Z0-9]*$/, `$1${item.token} `);
                      composerInput.setValue(nextVal);
                      window.requestAnimationFrame(() => textareaRef.current?.focus());
                    }}
                    className="flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition hover:bg-[var(--pq-hover)]"
                  >
                    <span className="shrink-0 font-mono font-semibold text-[var(--pq-accent)]">
                      {item.token}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[var(--pq-text-muted)]">
                      {l(item.zh, item.en)}
                    </span>
                  </button>
                ))}
              </div>
            ) : null}

            <textarea
              ref={textareaRef}
              value={composerInput.value}
              onChange={composerInput.onChange}
              onCompositionStart={composerInput.onCompositionStart}
              onCompositionEnd={composerInput.onCompositionEnd}
              onBlur={composerInput.onBlur}
              onPaste={(event) => void handlePaste(event)}
              onKeyDown={(event) => {
                if (event.key === 'Tab' && matchingQuickTemplates.length > 0) {
                  event.preventDefault();
                  composerInput.setValue(`${matchingQuickTemplates[0].command} `);
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey) {
                  if (isImeComposing(event) || composerInput.isComposingRef.current) {
                    return;
                  }

                  event.preventDefault();
                  if (canSubmit) {
                    onSubmit(event.currentTarget.value, composerInput.clear);
                  }
                }
              }}
              placeholder={
                hasBlocks
                  ? l(
                      '输入问题（支持 / 模板、@page N / @refs / @notes、Ctrl+V 粘贴图片）。Enter 发送，Shift+Enter 换行。',
                      'Ask a question (/ templates, @page N / @refs / @notes, Ctrl+V image). Enter to send, Shift+Enter for new line.',
                    )
                  : l(
                      '先加载文档结构块，可以获得更准确的回答。',
                      'Load document blocks before asking questions for more accurate answers.',
                    )
              }
              className="min-h-[52px] w-full resize-none overflow-y-auto rounded-2xl border-0 bg-transparent px-1 py-1 text-[15px] leading-7 text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
            />

            <div className="mt-3 flex flex-nowrap items-end justify-between gap-3">
              <div className="flex min-w-0 flex-1 flex-nowrap items-center gap-2 overflow-visible pb-1">
                {primaryComposerActions.map((action) => {
                  const Icon = action.icon;

                  return (
                    <button
                      key={action.key}
                      type="button"
                      onClick={action.onClick}
                      disabled={action.disabled}
                      title={action.label}
                      aria-label={action.label}
                      className="pq-icon-button h-10 w-10 shrink-0 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {action.key === 'screenshot' && screenshotLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                      ) : (
                        <Icon className="h-4 w-4" strokeWidth={1.8} />
                      )}
                    </button>
                  );
                })}

                {secondaryComposerActions.length > 0 ? (
                  <div ref={compactActionsMenuRef} className="relative shrink-0">
                    <button
                      type="button"
                      onClick={() => setCompactActionsOpen((open) => !open)}
                      title={l('更多操作', 'More actions')}
                      className="pq-icon-button h-10 w-10"
                      aria-label={l('更多操作', 'More actions')}
                      aria-expanded={compactActionsOpen}
                    >
                      <Plus className="h-4 w-4" strokeWidth={1.8} />
                    </button>

                    {compactActionsOpen ? (
                      <div className="pq-card absolute bottom-full left-0 z-50 mb-2 min-w-[180px] p-2">
                        {[
                          ...secondaryComposerActions,
                          ...(compactComposer
                            ? [
                                ...qaModeActions,
                                // Only put reasoningAction in overflow menu when ReasoningEffortPicker is hidden (ultraCompact).
                                ...(ultraCompactComposer ? [reasoningAction] : []),
                              ]
                            : []),
                        ].map((action) => {
                          const Icon = action.icon;
                          const active = 'active' in action ? action.active : false;

                          return (
                            <button
                              key={action.key}
                              type="button"
                              onClick={() => {
                                setCompactActionsOpen(false);
                                action.onClick();
                              }}
                              disabled={'disabled' in action ? action.disabled : false}
                              className={cn(
                                'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm transition disabled:cursor-not-allowed disabled:opacity-50',
                                active
                                  ? 'bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                                  : 'text-[var(--pq-text-muted)] hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)]',
                              )}
                            >
                              {'key' in action && action.key === 'screenshot' && screenshotLoading ? (
                                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={1.8} />
                              ) : (
                                <Icon className="h-4 w-4" strokeWidth={1.8} />
                              )}
                              <span>{action.label}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {!compactComposer ? (
                  qaModeActions.map((action) => {
                    const Icon = action.icon;

                    return (
                      <button
                        key={action.key}
                        type="button"
                        onClick={action.onClick}
                        title={action.label}
                        aria-label={action.label}
                        className={cn(
                          'pq-icon-button h-10 w-10 shrink-0 transition-all',
                          action.active &&
                            'border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)] shadow-[0_0_0_3px_var(--pq-accent-ring)]',
                        )}
                      >
                        <Icon className="h-4 w-4" strokeWidth={1.8} />
                      </button>
                    );
                  })
                ) : null}

                {!ultraCompactComposer ? (
                  <ReasoningEffortPicker
                    l={l}
                    value={qaReasoningEffort}
                    onChange={onQaReasoningEffortChange}
                    title={l('问答思考强度', 'QA reasoning effort')}
                    compact={compactComposer}
                  />
                ) : null}
              </div>

              <button
                type="button"
                onClick={() => {
                  if (selectedSessionRunning) { onStop?.(); return; }
                  onSubmit(textareaRef.current?.value ?? composerInput.value, composerInput.clear);
                }}
                disabled={selectedSessionRunning ? !onStop : !canSubmit}
                title={selectedSessionRunning ? l('停止生成', 'Stop generating') : l('发送', 'Send')}
                aria-label={selectedSessionRunning ? l('停止生成', 'Stop generating') : l('发送', 'Send')}
                className={cn(
                  'pq-button-primary shrink-0 text-sm disabled:cursor-not-allowed disabled:!bg-[var(--pq-surface-3)] disabled:!text-[var(--pq-text-faint)] disabled:!opacity-100',
                  compactComposer ? 'h-10 w-10 rounded-full px-0' : 'h-11 px-4',
                )}
              >
                {selectedSessionRunning ? (
                  <Square className="h-4 w-4" strokeWidth={1.9} />
                ) : (
                  <ArrowUp className="h-4 w-4" strokeWidth={1.9} />
                )}
                <span className={cn(compactComposer ? 'hidden' : 'hidden sm:inline')}>
                  {selectedSessionRunning ? l('停止', 'Stop') : l('发送', 'Send')}
                </span>
              </button>
            </div>
          </div>

          {qaRagEnabled ? (
            <div className="mt-2 flex flex-wrap items-center gap-1 px-1 text-[11px] text-[var(--pq-text-faint)]">
              <span className="mr-1">{l('检索模式', 'Retrieval')}</span>
              {([
                ['single', l('单轮', 'Single')],
                ['adaptive', l('多轮', 'Adaptive')],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onQaRetrievalModeChange(mode)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 transition',
                    qaRetrievalMode === mode
                      ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {label}
                </button>
              ))}
              <span className="mx-1 h-3 w-px bg-[var(--pq-border)]" />
              <span className="mr-1">{l('检索范围', 'Scope')}
              </span>
              {([
                ['current', l('当前文献', 'Current paper')],
                ['selected', l('选定文献', 'Selected papers')],
                ['library', l('全库', 'Whole library')],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => onQaScopeChange(mode, qaScopePaperIds)}
                  className={cn(
                    'rounded-full border px-2 py-0.5 transition',
                    qaScopeMode === mode
                      ? 'border-[var(--pq-accent)] bg-[var(--pq-accent-soft)] text-[var(--pq-accent)]'
                      : 'border-[var(--pq-border)] text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {label}
                </button>
              ))}
              {qaScopeMode === 'selected' ? (
                <SelectedPapersScopePopover
                  qaScopePaperIds={qaScopePaperIds}
                  qaScopePaperOptions={qaScopePaperOptions}
                  qaScopeCategories={qaScopeCategories}
                  onQaScopeChange={onQaScopeChange}
                  l={l}
                />
              ) : null}
            </div>
          ) : null}

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-[var(--pq-text-faint)]">
            <span>
              {hasBlocks
                ? l(
                    qaRagEnabled
                      ? '回答会优先尝试本地 RAG，然后回退到文档内容。'
                      : '回答会直接使用文档内容。',
                    qaRagEnabled
                      ? 'Responses try local RAG first, then fall back to document content.'
                      : 'Responses use the document content directly.',
                  )
                : l('先加载结构化内容，可以获得更好的回答。', 'Load structured blocks first for better answers.')}
            </span>
            <span>
              {selectedSessionRunning
                ? l('模型回复中...', 'Model is replying...')
                : l('Enter 发送 · Shift+Enter 换行', 'Enter to send · Shift+Enter for a new line')}
            </span>
          </div>
          </div>
        </div>
      </div>

      {historyOpen ? (
        <div
          ref={historyPopoverRef}
          className="pq-card pq-model-menu absolute right-3 top-[58px] z-40 flex max-h-[min(78%,540px)] w-[360px] max-w-[calc(100%-24px)] flex-col overflow-hidden p-0 shadow-[0_18px_48px_rgba(15,23,42,0.18)]"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--pq-border-subtle)] px-3.5 py-2.5">
            <div className="flex items-center gap-1.5 text-sm font-semibold text-[var(--pq-text)]">
              <MessageSquareText className="h-4 w-4 shrink-0 text-[var(--pq-accent)]" strokeWidth={1.9} />
              <span>{l('对话历史', 'Chat History')}</span>
              <span className="text-xs font-normal text-[var(--pq-text-faint)]">
                ({historySearchHits ? historySearchHits.length : orderedSessions.length})
              </span>
            </div>
            <div className="flex items-center gap-1">
              {historyScopeTab === 'global' ? (
                <button
                  type="button"
                  onClick={() => handleCreateSessionClick('global')}
                  title={l('新建跨文献全局会话', 'New cross-paper global chat')}
                  className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-2 text-[11px] font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                >
                  <Plus className="h-3 w-3" strokeWidth={2} />
                  <span>{l('跨文献', 'Global')}</span>
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setHistoryOpen(false)}
                title={l('关闭', 'Close')}
                aria-label={l('关闭', 'Close')}
                className="pq-icon-button h-7 w-7"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
            </div>
          </div>

          <div className="shrink-0 space-y-2 border-b border-[var(--pq-border-subtle)] bg-[var(--pq-surface-1)]/60 px-3 py-2">
            <div className="flex items-center gap-1.5 rounded-lg border border-[var(--pq-border)] bg-[var(--pq-surface)] px-2.5 py-1.5 focus-within:border-[var(--pq-accent)]">
              <Search className="h-3.5 w-3.5 shrink-0 text-[var(--pq-text-faint)]" strokeWidth={1.8} />
              <input
                type="text"
                value={historySearchQuery}
                onChange={(event) => {
                  const next = event.target.value;
                  setHistorySearchQuery(next);
                  if (next.trim() && historyScopeTab === 'paper' && !historySearchQuery.trim()) {
                    // 首次输入搜索词时默认保留当前视图，用户可一键切「全部」搜跨文献历史。
                  }
                }}
                placeholder={l('搜索会话标题或问答正文…', 'Search titles or chat content...')}
                aria-label={l('搜索会话标题或问答正文', 'Search titles or chat content')}
                className="min-w-0 flex-1 bg-transparent text-xs text-[var(--pq-text)] outline-none placeholder:text-[var(--pq-text-faint)]"
              />
              {historySearching ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]" strokeWidth={1.8} />
              ) : historySearchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setHistorySearchQuery('');
                    setHistorySearchHits(null);
                  }}
                  aria-label={l('清空搜索', 'Clear search')}
                  className="text-[var(--pq-text-faint)] transition hover:text-[var(--pq-text)]"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.8} />
                </button>
              ) : null}
            </div>

            <div className="grid grid-cols-3 gap-1 rounded-lg bg-[var(--pq-surface-2)] p-0.5 text-[11px]">
              {([
                ['paper', l(`当前文献 (${orderedPaperSessions.length})`, `This Paper (${orderedPaperSessions.length})`)],
                ['global', l(`跨文献全局 (${orderedGlobalSessions.length})`, `Global (${orderedGlobalSessions.length})`)],
                ['all', l('全部会话', 'All Chats')],
              ] as const).map(([tabKey, tabLabel]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setHistoryScopeTab(tabKey)}
                  className={cn(
                    'truncate rounded-md px-2 py-1 font-medium transition',
                    historyScopeTab === tabKey
                      ? 'bg-[var(--pq-surface)] text-[var(--pq-accent)] shadow-xs'
                      : 'text-[var(--pq-text-muted)] hover:text-[var(--pq-text)]',
                  )}
                >
                  {tabLabel}
                </button>
              ))}
            </div>
          </div>

          <div
            ref={historyRootRef}
            onWheelCapture={handleHistoryWheelCapture}
            data-wheel-scroll-target
            className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain p-2"
          >
            {(() => {
              const displayItems: Array<{
                session: DocumentChatSession;
                matchedSnippet?: string | null;
              }> = historySearchHits
                ? historySearchHits.map((hit) => ({
                    session: hit.session,
                    matchedSnippet: hit.matchedSnippet,
                  }))
                : orderedSessions.map((session) => ({ session }));

              if (displayItems.length === 0) {
                return (
                  <div className="rounded-[var(--pq-radius-sm)] border border-dashed border-[var(--pq-border)] px-4 py-6 text-center text-sm leading-6 text-[var(--pq-text-muted)]">
                    {debouncedHistoryQuery ? (
                      <div className="space-y-2">
                        <div>{l('未找到匹配的会话记录。', 'No matching chat sessions found.')}</div>
                        {historyScopeTab !== 'all' ? (
                          <button
                            type="button"
                            onClick={() => setHistoryScopeTab('all')}
                            className="text-xs font-medium text-[var(--pq-accent)] hover:underline"
                          >
                            {l('在全部文献会话中搜索', 'Search across all papers')}
                          </button>
                        ) : null}
                      </div>
                    ) : historyScopeTab === 'global' ? (
                      <div className="space-y-2">
                        <div>
                          {l(
                            '还没有跨文献全局会话。切换检索范围到「选定文献」或「全库」即可自动发起，或点击下方新建。',
                            'No cross-paper global chats yet. Switch scope to Selected or Whole Library, or create one below.',
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => handleCreateSessionClick('global')}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-3 py-1 text-xs font-medium text-[var(--pq-accent)] transition hover:bg-[var(--pq-accent-bg-hover)]"
                        >
                          <Globe className="h-3.5 w-3.5" strokeWidth={1.8} />
                          <span>{l('新建跨文献全局会话', 'New global chat')}</span>
                        </button>
                      </div>
                    ) : (
                      l('还没有问答历史。创建新对话后即可开始。', 'No chat history yet. Create a new chat to get started.')
                    )}
                  </div>
                );
              }

              return (
                <div className="space-y-0.5">
                  {displayItems.map(({ session, matchedSnippet }) => {
                    const active = session.id === selectedSessionId;
                    const running = runningSessionIdSet.has(session.id);
                    const isRenaming = renamingSessionId === session.id;
                    const msgCount = session.messageCount ?? session.messages.length;
                    const isGlobal = session.scopeType === 'global';
                    const isOtherPaper =
                      !isGlobal &&
                      Boolean(session.workspaceId) &&
                      Boolean(currentPaperWorkspaceId) &&
                      session.workspaceId !== currentPaperWorkspaceId;
                    const otherPaperTitle = isOtherPaper && session.workspaceId
                      ? resolvePaperTitleByWorkspaceId?.(session.workspaceId) ?? session.workspaceId
                      : null;

                    return (
                      <div
                        key={session.id}
                        className={cn(
                          'group flex items-center gap-1 rounded-[var(--pq-radius-sm)] px-2 py-1.5 transition',
                          active ? 'bg-[var(--pq-accent-soft)]' : 'hover:bg-[var(--pq-hover)]',
                        )}
                      >
                        {isRenaming ? (
                          <input
                            type="text"
                            value={renameDraft}
                            onChange={(event) => setRenameDraft(event.target.value)}
                            onBlur={() => commitSessionRename(session.id)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                commitSessionRename(session.id);
                              } else if (event.key === 'Escape') {
                                setRenamingSessionId(null);
                              }
                            }}
                            className="min-w-0 flex-1 rounded border border-[var(--pq-accent)] bg-[var(--pq-surface)] px-2 py-1 text-xs text-[var(--pq-text)] outline-none"
                            autoFocus
                          />
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              onSessionSelect(session.id, session);
                              setHistoryOpen(false);
                            }}
                            className="min-w-0 flex-1 rounded-lg px-1 py-0.5 text-left"
                          >
                            <div className="flex items-center gap-1.5">
                              {isGlobal ? (
                                <span
                                  className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--pq-accent-border)] bg-[var(--pq-accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--pq-accent)]"
                                  title={l('跨文献全局会话', 'Cross-paper global chat')}
                                >
                                  <Globe className="h-2.5 w-2.5" strokeWidth={2} />
                                  <span>{l('全局', 'Global')}</span>
                                </span>
                              ) : null}
                              <span
                                className={cn(
                                  'truncate text-sm font-medium',
                                  active ? 'text-[var(--pq-accent)]' : 'text-[var(--pq-text)]',
                                )}
                              >
                                {session.title || l('未命名对话', 'Untitled Chat')}
                              </span>
                            </div>
                            {otherPaperTitle ? (
                              <div className="mt-0.5 truncate text-[11px] text-[var(--pq-text-muted)]">
                                {l(`来源：${otherPaperTitle}`, `Paper: ${otherPaperTitle}`)}
                              </div>
                            ) : null}
                            {matchedSnippet ? (
                              <div className="mt-1 line-clamp-2 rounded-md bg-[var(--pq-surface-2)] px-2 py-1 text-[11px] leading-4 text-[var(--pq-text-muted)]">
                                {matchedSnippet}
                              </div>
                            ) : null}
                            <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[var(--pq-text-faint)]">
                              <span>{formatChatSessionTime(session.updatedAt || session.createdAt, locale)}</span>
                              <span>·</span>
                              <span>
                                {l(
                                  `${msgCount} 条消息`,
                                  `${msgCount} msg${msgCount === 1 ? '' : 's'}`,
                                )}
                              </span>
                            </div>
                          </button>
                        )}
                        {running ? (
                          <Loader2
                            className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--pq-accent)]"
                            strokeWidth={1.8}
                          />
                        ) : null}
                        {!isRenaming && onSessionRename ? (
                          <button
                            type="button"
                            onClick={() => {
                              setRenamingSessionId(session.id);
                              setRenameDraft(session.title || '');
                            }}
                            className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-text-muted)] opacity-0 transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus:opacity-100 group-hover:opacity-100"
                            aria-label={l('重命名会话', 'Rename chat')}
                            title={l('重命名会话', 'Rename chat')}
                          >
                            <Pencil className="h-3.5 w-3.5" strokeWidth={1.8} />
                          </button>
                        ) : null}
                        {!isRenaming && msgCount > 0 && onExportSessionMarkdown ? (
                          <button
                            type="button"
                            onClick={() => onExportSessionMarkdown(session.id)}
                            className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-text-muted)] opacity-0 transition hover:bg-[var(--pq-hover)] hover:text-[var(--pq-text)] focus:opacity-100 group-hover:opacity-100"
                            aria-label={l('导出 Markdown', 'Export Markdown')}
                            title={l('导出为 Markdown', 'Export as Markdown')}
                          >
                            <Download className="h-3.5 w-3.5" strokeWidth={1.8} />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={running}
                          onClick={() => void handleRequestDeleteSession(session)}
                          className="pq-icon-button h-7 w-7 shrink-0 rounded-lg border border-transparent bg-transparent text-[var(--pq-danger)] opacity-0 transition hover:bg-[var(--pq-error-bg)] focus:opacity-100 disabled:cursor-not-allowed disabled:text-[var(--pq-text-faint)] disabled:opacity-40 group-hover:opacity-100"
                          aria-label={l('删除会话', 'Delete chat')}
                          title={l('删除会话', 'Delete chat')}
                        >
                          <Trash2 className="h-3.5 w-3.5" strokeWidth={1.8} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function ChatPanel(props: ChatWorkspacePanelProps) {
  const l = useReaderChatLocaleText();

  return (
    <SectionCard
      title={l('文档问答', 'Document Chat')}
      description={l('围绕当前论文进行多轮问答。', 'Run multi-turn QA grounded in the current paper.',
      )}
      icon={<MessageSquare className="h-4 w-4" strokeWidth={1.8} />}
      contentClassName="p-0"
    >
      <ChatWorkspacePanel {...props} />
    </SectionCard>
  );
}
