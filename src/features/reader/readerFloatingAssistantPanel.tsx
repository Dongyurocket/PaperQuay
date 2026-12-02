import { useEffect, useRef, useState } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { ChatWorkspacePanel, type ChatWorkspacePanelProps } from './assistantSidebarChat';
import { usePointerDragResize } from './usePointerDragResize';

const FLOATING_RECT_STORAGE_KEY = 'paperquay:floating-assistant-rect:v1';
const DEFAULT_FLOATING_WIDTH = 760;
const DEFAULT_FLOATING_HEIGHT = 680;
const MIN_FLOATING_WIDTH = 360;
const MIN_FLOATING_HEIGHT = 320;
const VIEWPORT_MARGIN = 12;

interface FloatingAssistantRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clampFloatingValue(value: number, min: number, max: number) {
  if (max < min) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

function clampRectToViewport(rect: FloatingAssistantRect): FloatingAssistantRect {
  if (typeof window === 'undefined') {
    return rect;
  }
  const maxWidth = Math.max(MIN_FLOATING_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
  const maxHeight = Math.max(MIN_FLOATING_HEIGHT, window.innerHeight - VIEWPORT_MARGIN * 2);
  const width = Math.round(clampFloatingValue(rect.width, MIN_FLOATING_WIDTH, maxWidth));
  const height = Math.round(clampFloatingValue(rect.height, MIN_FLOATING_HEIGHT, maxHeight));
  const maxX = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
  const maxY = Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN);

  return {
    x: Math.round(clampFloatingValue(rect.x, VIEWPORT_MARGIN, maxX)),
    y: Math.round(clampFloatingValue(rect.y, VIEWPORT_MARGIN, maxY)),
    width,
    height,
  };
}

function getInitialFloatingAssistantRect(): FloatingAssistantRect {
  const defaultWidth = typeof window === 'undefined'
    ? DEFAULT_FLOATING_WIDTH
    : Math.min(DEFAULT_FLOATING_WIDTH, Math.max(MIN_FLOATING_WIDTH, window.innerWidth - 48));
  const defaultHeight = typeof window === 'undefined'
    ? DEFAULT_FLOATING_HEIGHT
    : Math.min(DEFAULT_FLOATING_HEIGHT, Math.max(MIN_FLOATING_HEIGHT, window.innerHeight - 96));
  const fallback: FloatingAssistantRect = {
    x: typeof window === 'undefined' ? 620 : Math.max(VIEWPORT_MARGIN, window.innerWidth - defaultWidth - 68),
    y: 68,
    width: defaultWidth,
    height: defaultHeight,
  };

  if (typeof window === 'undefined') {
    return fallback;
  }

  try {
    const raw = window.localStorage.getItem(FLOATING_RECT_STORAGE_KEY);
    if (!raw) {
      return clampRectToViewport(fallback);
    }
    const parsed = JSON.parse(raw) as Partial<FloatingAssistantRect>;
    if (
      typeof parsed?.x === 'number' &&
      typeof parsed?.y === 'number' &&
      typeof parsed?.width === 'number' &&
      typeof parsed?.height === 'number' &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y) &&
      Number.isFinite(parsed.width) &&
      Number.isFinite(parsed.height)
    ) {
      return clampRectToViewport({
        x: parsed.x,
        y: parsed.y,
        width: parsed.width,
        height: parsed.height,
      });
    }
  } catch {
    // 忽略损坏的本地缓存。
  }

  return clampRectToViewport(fallback);
}

function persistFloatingAssistantRect(rect: FloatingAssistantRect) {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    window.localStorage.setItem(FLOATING_RECT_STORAGE_KEY, JSON.stringify(rect));
  } catch {
    // 忽略配额错误。
  }
}

export type FloatingAssistantChatProps = ChatWorkspacePanelProps;

export interface FloatingAssistantPanelProps {
  title: string;
  onAttachAssistant: () => void;
  chatProps: FloatingAssistantChatProps;
}

export function FloatingAssistantPanel({
  title,
  onAttachAssistant,
  chatProps,
}: FloatingAssistantPanelProps) {
  const l = useLocaleText();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const startPanelDrag = usePointerDragResize();
  const [panelRectState, setPanelRectState] = useState<FloatingAssistantRect>(
    getInitialFloatingAssistantRect,
  );
  const latestRectRef = useRef(panelRectState);
  latestRectRef.current = panelRectState;

  useEffect(() => {
    const handleWindowResize = () => {
      setPanelRectState((current) => {
        const next = clampRectToViewport(current);
        persistFloatingAssistantRect(next);
        return next;
      });
    };

    window.addEventListener('resize', handleWindowResize);
    return () => {
      window.removeEventListener('resize', handleWindowResize);
    };
  }, []);

  useEffect(() => {
    const element = panelRef.current;
    if (!element || typeof ResizeObserver === 'undefined') {
      return undefined;
    }

    let timer: number | null = null;
    const observer = new ResizeObserver(() => {
      const rect = element.getBoundingClientRect();
      if (rect.width < MIN_FLOATING_WIDTH || rect.height < MIN_FLOATING_HEIGHT) {
        return;
      }
      const nextWidth = Math.round(rect.width);
      const nextHeight = Math.round(rect.height);
      if (
        Math.abs(nextWidth - latestRectRef.current.width) < 2 &&
        Math.abs(nextHeight - latestRectRef.current.height) < 2
      ) {
        return;
      }
      const nextRect = clampRectToViewport({
        ...latestRectRef.current,
        width: nextWidth,
        height: nextHeight,
      });
      latestRectRef.current = nextRect;
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => {
        timer = null;
        persistFloatingAssistantRect(latestRectRef.current);
      }, 150);
    });

    observer.observe(element);
    return () => {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      observer.disconnect();
    };
  }, []);

  return (
    <div
      ref={panelRef}
      className="fixed z-40 flex min-h-[320px] min-w-[360px] max-h-[calc(100vh-24px)] max-w-[calc(100vw-24px)] resize flex-col overflow-hidden rounded-[var(--pq-radius-lg)] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-dialog)] backdrop-blur-xl"
      style={{
        left: panelRectState.x,
        top: panelRectState.y,
        width: panelRectState.width,
        height: panelRectState.height,
      }}
    >
      <div
        className="flex cursor-move items-center justify-between gap-3 border-b border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-3"
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest('button')) {
            return;
          }

          const domRect = panelRef.current?.getBoundingClientRect();
          const startX = event.clientX;
          const startY = event.clientY;
          const startPanelX = domRect?.left ?? panelRectState.x;
          const startPanelY = domRect?.top ?? panelRectState.y;

          startPanelDrag(event, {
            cursor: 'move',
            onMove: (moveEvent) => {
              const currentDomRect = panelRef.current?.getBoundingClientRect();
              const currentWidth = currentDomRect?.width ?? latestRectRef.current.width;
              const currentHeight = currentDomRect?.height ?? latestRectRef.current.height;
              const next = clampRectToViewport({
                x: startPanelX + moveEvent.clientX - startX,
                y: startPanelY + moveEvent.clientY - startY,
                width: currentWidth,
                height: currentHeight,
              });
              latestRectRef.current = next;
              setPanelRectState(next);
            },
            onEnd: () => {
              persistFloatingAssistantRect(latestRectRef.current);
            },
          });
        }}
      >
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-[0.16em] text-[var(--pq-text-faint)]">
            {l('独立文档问答', 'Detached Document Chat')}
          </div>
          <div className="mt-1 truncate text-sm font-semibold text-[var(--pq-text)]">{title}</div>
        </div>
        <button
          type="button"
          onClick={onAttachAssistant}
          className="pq-button px-3 py-2 text-xs"
        >
          {l('停靠回右侧', 'Dock Back')}
        </button>
      </div>

      <div className="min-h-0 flex-1 bg-[var(--pq-bg-primary)]">
        <ChatWorkspacePanel
          {...chatProps}
          assistantDetached
          layoutMode="workspace"
        />
      </div>
    </div>
  );
}
