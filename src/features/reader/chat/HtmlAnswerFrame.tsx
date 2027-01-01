import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import katex from 'katex';
import { useThemeStore } from '../../../stores/useThemeStore';
import type { DocumentChatCitation } from '../../../types/reader';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import { createAcademicKatexOptions, preprocessLatexForKatex } from '../../../utils/katexConfig';
import { sanitizeHtmlAnswerFragment } from '../../../utils/safeHtml';
import { MarkdownPreview } from '../assistantSidebarPrimitives';
import {
  enhanceHtmlFragmentForSandbox,
  findCitationByHref,
  injectCitationLinks,
} from '../readerQaCitations';
import { useDebouncedValue, useReaderChatLocaleText } from './chatHelpers';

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

function appendHtmlSegment(segments: HtmlAnswerSegment[], content: string) {
  const trimmed = normalizeHtmlFragment(content);

  if (trimmed) {
    segments.push({ kind: 'html', content: trimmed });
  }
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

export function shouldRenderHtmlAnswerPreview(content: string): boolean {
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

export type HtmlAnswerTheme = 'light' | 'dark';

export interface HtmlAnswerThemePalette {
  colorScheme: HtmlAnswerTheme;
  surface: string;
  surfaceMuted: string;
  text: string;
  textMuted: string;
  heading: string;
  link: string;
  border: string;
  tableBorder: string;
  tableHeadBg: string;
  tableHeadText: string;
  codeBg: string;
  codeText: string;
  preBg: string;
  preText: string;
  preBorder: string;
  blockquoteBorder: string;
  blockquoteBg: string;
  blockquoteText: string;
  citeBorder: string;
  citeBg: string;
  citeBgHover: string;
  citeText: string;
}

export const HTML_ANSWER_THEME_TOKENS: Record<HtmlAnswerTheme, HtmlAnswerThemePalette> = {
  light: {
    colorScheme: 'light',
    surface: '#ffffff',
    surfaceMuted: '#f2f4f7',
    text: '#0f172a',
    textMuted: '#475569',
    heading: '#0f172a',
    link: '#1e3a6e',
    border: 'rgba(15, 23, 42, 0.09)',
    tableBorder: '#e2e8f0',
    tableHeadBg: '#f2f4f7',
    tableHeadText: '#0f172a',
    codeBg: '#f2f4f7',
    codeText: '#162c56',
    preBg: '#0f172a',
    preText: '#e2e8f0',
    preBorder: '#1e293b',
    blockquoteBorder: '#1e3a6e',
    blockquoteBg: '#eff4fb',
    blockquoteText: '#0f172a',
    citeBorder: 'rgba(30, 58, 110, 0.28)',
    citeBg: '#eff4fb',
    citeBgHover: '#dbeafe',
    citeText: '#162c56',
  },
  dark: {
    colorScheme: 'dark',
    surface: '#131720',
    surfaceMuted: '#191e28',
    text: '#eef2f7',
    textMuted: '#b6c2d3',
    heading: '#f8fafc',
    link: '#8ec2ff',
    border: 'rgba(226, 232, 240, 0.1)',
    tableBorder: '#2a3140',
    tableHeadBg: '#191e28',
    tableHeadText: '#f1f5f9',
    codeBg: '#212734',
    codeText: '#b3d6ff',
    preBg: '#0c0f14',
    preText: '#e2e8f0',
    preBorder: '#2a3140',
    blockquoteBorder: '#8ec2ff',
    blockquoteBg: '#162033',
    blockquoteText: '#e2e8f0',
    citeBorder: 'rgba(142, 194, 255, 0.34)',
    citeBg: '#162033',
    citeBgHover: '#1d2d4a',
    citeText: '#b3d6ff',
  },
};

export function buildSandboxHtml(
  fragment: string,
  citations?: DocumentChatCitation[],
  theme: HtmlAnswerTheme = 'light',
): string {
  const normalized = normalizeHtmlFragment(fragment);
  const sanitized = sanitizeHtmlAnswerFragment(normalized);
  const html = enhanceHtmlFragmentForSandbox(sanitized, {
    citations,
    renderMath: renderSandboxKatex,
  });
  const palette = HTML_ANSWER_THEME_TOKENS[theme];

  return `<!doctype html>
<html data-theme="${palette.colorScheme}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:;" />
    <style>
      :root {
        color-scheme: ${palette.colorScheme};
        --pq-surface-1: ${palette.surface};
        --pq-surface-2: ${palette.surfaceMuted};
        --pq-text: ${palette.text};
        --pq-text-muted: ${palette.textMuted};
        --pq-border: ${palette.border};
        --pq-accent: ${palette.link};
        --pq-accent-bg: ${palette.blockquoteBg};
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
        line-height: 1.65;
        color: ${palette.text};
        background: transparent;
      }
      * { box-sizing: border-box; }
      html {
        margin: 0;
        padding: 0;
        min-width: 0;
        overflow: hidden;
        background: transparent;
        color: ${palette.text};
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
        color: ${palette.text};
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
      h1, h2, h3, h4 { margin: 1.1em 0 0.55em; line-height: 1.25; color: ${palette.heading}; }
      h1 { font-size: 1.35rem; }
      h2 { font-size: 1.15rem; }
      h3 { font-size: 1rem; }
      p, ul, ol, blockquote, table, pre { margin: 0.75em 0; }
      ul, ol { padding-left: 1.35rem; }
      a { color: ${palette.link}; }
      table { width: 100%; border-collapse: collapse; overflow: hidden; }
      th, td { border: 1px solid ${palette.tableBorder}; padding: 8px 10px; vertical-align: top; }
      th { background: ${palette.tableHeadBg}; color: ${palette.tableHeadText}; text-align: left; font-weight: 600; }
      code { border-radius: 6px; background: ${palette.codeBg}; padding: 0.1rem 0.35rem; color: ${palette.codeText}; }
      pre {
        max-width: 100%;
        overflow-x: auto;
        border: 1px solid ${palette.preBorder};
        border-radius: 14px;
        background: ${palette.preBg};
        padding: 12px;
        color: ${palette.preText};
      }
      pre code { background: transparent; color: inherit; padding: 0; }
      blockquote {
        border-left: 4px solid ${palette.blockquoteBorder};
        background: ${palette.blockquoteBg};
        padding: 10px 12px;
        color: ${palette.blockquoteText};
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
        border: 1px solid ${palette.citeBorder};
        background: ${palette.citeBg};
        color: ${palette.citeText};
        font-size: 11px;
        font-weight: 600;
        line-height: 1;
        vertical-align: super;
        cursor: pointer;
      }
      .pq-cite-badge:hover {
        background: ${palette.citeBgHover};
      }
    </style>
  </head>
  <body>${html}</body>
</html>`;
}

export function HtmlAnswerFrame({
  content,
  citations,
  onCitationClick,
  onHeightChange,
}: {
  content: string;
  citations?: DocumentChatCitation[];
  onCitationClick?: (citation: DocumentChatCitation) => void;
  onHeightChange?: () => void;
}) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const frameContainerRef = useRef<HTMLDivElement | null>(null);
  const citationBridgeCleanupRef = useRef<(() => void) | null>(null);
  const contentResizeObserverRef = useRef<ResizeObserver | null>(null);
  const frameVisibleRef = useRef(typeof IntersectionObserver === 'undefined');
  const measureFrameRef = useRef(0);
  const pendingResizeRef = useRef(false);
  const previousHeightRef = useRef(180);
  const onHeightChangeRef = useRef(onHeightChange);
  onHeightChangeRef.current = onHeightChange;
  const frameId = useId();
  const [height, setHeight] = useState(180);
  const resolvedTheme = useThemeStore((state) => state.resolved);
  const debouncedContent = useDebouncedValue(content, 250);
  const srcDoc = useMemo(
    () => buildSandboxHtml(debouncedContent, citations, resolvedTheme),
    [citations, debouncedContent, resolvedTheme],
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

    const bodyHeight = Math.max(
      typeof body.getBoundingClientRect === 'function' ? body.getBoundingClientRect().height : 0,
      body.offsetHeight,
      body.clientHeight > 0 ? 0 : body.scrollHeight,
    );
    const nextHeight = Math.ceil(bodyHeight + 4);

    if (Number.isFinite(nextHeight)) {
      const clampedHeight = Math.max(120, nextHeight);
      setHeight((currentHeight) =>
        Math.abs(currentHeight - clampedHeight) > 2 ? clampedHeight : currentHeight,
      );
    }
  }, []);

  const scheduleHeightMeasure = useCallback(() => {
    if (!frameVisibleRef.current) {
      pendingResizeRef.current = true;
      return;
    }
    if (isPaneResizeActive()) {
      pendingResizeRef.current = true;
      return;
    }
    if (measureFrameRef.current) return;
    measureFrameRef.current = window.requestAnimationFrame(() => {
      measureFrameRef.current = 0;
      if (!frameVisibleRef.current || isPaneResizeActive()) {
        pendingResizeRef.current = true;
        return;
      }
      pendingResizeRef.current = false;
      resizeFrame();
    });
  }, [resizeFrame]);

  useEffect(() => {
    scheduleHeightMeasure();
    const fallback = window.setTimeout(scheduleHeightMeasure, 250);

    return () => {
      window.clearTimeout(fallback);
    };
  }, [debouncedContent, scheduleHeightMeasure]);

  useEffect(() => {
    const finishPaneResize = () => {
      if (!pendingResizeRef.current) return;
      pendingResizeRef.current = false;
      scheduleHeightMeasure();
    };
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
    return () => window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
  }, [scheduleHeightMeasure]);

  useEffect(() => {
    if (previousHeightRef.current === height) return;
    previousHeightRef.current = height;
    onHeightChangeRef.current?.();
  }, [height]);

  useEffect(() => () => {
    citationBridgeCleanupRef.current?.();
    citationBridgeCleanupRef.current = null;
    contentResizeObserverRef.current?.disconnect();
    contentResizeObserverRef.current = null;
    if (measureFrameRef.current) {
      window.cancelAnimationFrame(measureFrameRef.current);
      measureFrameRef.current = 0;
    }
  }, []);

  useEffect(() => {
    const element = frameContainerRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      frameVisibleRef.current = true;
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      frameVisibleRef.current = visible;
      if (visible) scheduleHeightMeasure();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      frameVisibleRef.current = true;
    };
  }, [scheduleHeightMeasure]);

  const handleLoad = useCallback(() => {
    scheduleHeightMeasure();
    citationBridgeCleanupRef.current?.();
    citationBridgeCleanupRef.current = attachCitationBridge() ?? null;
    contentResizeObserverRef.current?.disconnect();
    contentResizeObserverRef.current = null;
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => scheduleHeightMeasure());
      const iframeDocument = iframeRef.current?.contentDocument;
      if (frameContainerRef.current) observer.observe(frameContainerRef.current);
      if (iframeDocument?.body) observer.observe(iframeDocument.body);
      contentResizeObserverRef.current = observer;
    }
  }, [attachCitationBridge, scheduleHeightMeasure]);

  return (
    <div ref={frameContainerRef} className="w-full overflow-x-auto overscroll-x-contain">
      <iframe
        ref={iframeRef}
        title="HTML answer preview"
        data-pq-html-theme={resolvedTheme}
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

export function HtmlAnswerPreview({
  content,
  citations,
  onCitationClick,
  streaming = false,
  onHeightChange,
}: {
  content: string;
  citations?: DocumentChatCitation[];
  onCitationClick?: (citation: DocumentChatCitation) => void;
  streaming?: boolean;
  onHeightChange?: () => void;
}) {
  const l = useReaderChatLocaleText();
  const segments = useMemo(
    () => (streaming ? [] : parseHtmlAnswerSegments(content)),
    [content, streaming],
  );

  if (streaming) {
    const preview = content.length > 1200 ? `…\n${content.slice(-1200)}` : content;
    return (
      <div
        data-html-answer-streaming="true"
        data-html-answer-source-length={content.length}
        className="w-full min-w-0 overflow-hidden rounded-2xl border border-[var(--pq-accent-border)] bg-[var(--pq-accent-bg)]"
      >
        <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs leading-5 text-[var(--pq-accent)]">
          <span>{l('正在生成可视化预览...', 'Generating visual preview...')}</span>
          <span className="shrink-0 tabular-nums text-[var(--pq-text-faint)]">
            {l(`${content.length} 字符`, `${content.length} chars`)}
          </span>
        </div>
        {preview.trim() ? (
          <pre
            aria-label={l('HTML 源代码流式预览', 'Streaming HTML source preview')}
            className="max-h-36 overflow-hidden whitespace-pre-wrap border-t border-[var(--pq-border-soft)] bg-[var(--pq-surface-2)] px-3 py-2 font-mono text-[11px] leading-5 text-[var(--pq-text-muted)]"
          >
            {preview}
          </pre>
        ) : null}
        <div className="border-t border-[var(--pq-border-soft)] px-3 py-2 text-[11px] leading-5 text-[var(--pq-text-muted)]">
          {l('回答接收完成后一次性渲染交互预览。', 'The interactive preview renders once the answer completes.')}
        </div>
      </div>
    );
  }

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
            onHeightChange={onHeightChange}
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
