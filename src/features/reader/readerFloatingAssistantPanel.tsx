import { useEffect, useRef, useState } from 'react';
import { useLocaleText } from '../../i18n/uiLanguage';
import { ChatWorkspacePanel, type ChatWorkspacePanelProps } from './assistantSidebarChat';
import {
  isPaneResizeActive,
  RESIZE_END_EVENT,
  usePaneResizeSession,
} from '../../ui/paneResizeSession';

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

function sameFloatingAssistantRect(left: FloatingAssistantRect, right: FloatingAssistantRect) {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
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
  const paneResizeSession = usePaneResizeSession();
  const [panelRectState, setPanelRectState] = useState<FloatingAssistantRect>(
    getInitialFloatingAssistantRect,
  );
  const latestRectRef = useRef(panelRectState);
  const persistedRectRef = useRef(panelRectState);

  useEffect(() => {
    latestRectRef.current = panelRectState;
  }, [panelRectState]);

  useEffect(() => {
    const handleWindowResize = () => {
      if (isPaneResizeActive()) {
        return;
      }
      setPanelRectState((current) => {
        const next = clampRectToViewport(current);
        latestRectRef.current = next;
        persistFloatingAssistantRect(next);
        persistedRectRef.current = next;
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
    let pendingResize: { width: number; height: number } | null = null;
    let waitingForPaneResizeEnd = false;
    const applyPendingResize = () => {
      if (!pendingResize || isPaneResizeActive()) {
        if (pendingResize) waitingForPaneResizeEnd = true;
        return;
      }
      waitingForPaneResizeEnd = false;
      const { width, height } = pendingResize;
      pendingResize = null;
      const next = clampRectToViewport({
        ...latestRectRef.current,
        width,
        height,
      });
      if (sameFloatingAssistantRect(next, persistedRectRef.current)) {
        return;
      }
      element.style.left = `${next.x}px`;
      element.style.top = `${next.y}px`;
      element.style.width = `${next.width}px`;
      element.style.height = `${next.height}px`;
      latestRectRef.current = next;
      setPanelRectState(next);
      persistFloatingAssistantRect(next);
      persistedRectRef.current = next;
    };
    const handlePaneResizeEnd = () => {
      if (!waitingForPaneResizeEnd || isPaneResizeActive()) {
        return;
      }
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      applyPendingResize();
    };
    const observer = new ResizeObserver(() => {
      if (isPaneResizeActive()) {
        return;
      }
      const rect = element.getBoundingClientRect();
      if (rect.width < MIN_FLOATING_WIDTH || rect.height < MIN_FLOATING_HEIGHT) {
        return;
      }
      const nextWidth = Math.round(rect.width);
      const nextHeight = Math.round(rect.height);
      const referenceWidth = pendingResize?.width ?? latestRectRef.current.width;
      const referenceHeight = pendingResize?.height ?? latestRectRef.current.height;
      if (
        Math.abs(nextWidth - referenceWidth) < 2 &&
        Math.abs(nextHeight - referenceHeight) < 2
      ) {
        return;
      }
      pendingResize = { width: nextWidth, height: nextHeight };
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      timer = window.setTimeout(() => {
        timer = null;
        applyPendingResize();
      }, 150);
    });

    observer.observe(element);
    window.addEventListener(RESIZE_END_EVENT, handlePaneResizeEnd);
    return () => {
      window.removeEventListener(RESIZE_END_EVENT, handlePaneResizeEnd);
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (pendingResize !== null || waitingForPaneResizeEnd) {
        const next = pendingResize
          ? clampRectToViewport({
              ...latestRectRef.current,
              width: pendingResize.width,
              height: pendingResize.height,
            })
          : latestRectRef.current;
        if (!sameFloatingAssistantRect(next, persistedRectRef.current)) {
          persistFloatingAssistantRect(next);
          persistedRectRef.current = next;
        }
      }
      observer.disconnect();
    };
  }, []);

  return (
    <div
      ref={panelRef}
      data-pane-resize-root="floating"
      className="fixed z-40 flex min-h-[320px] min-w-[360px] max-h-[calc(100vh-24px)] max-w-[calc(100vw-24px)] resize flex-col overflow-hidden rounded-[var(--pq-radius-lg)] border border-[var(--pq-border)] bg-[var(--pq-bg-elevated)] shadow-[var(--pq-shadow-dialog)] backdrop-blur-xl"
      style={{
        left: panelRectState.x,
        top: panelRectState.y,
        width: panelRectState.width,
        height: panelRectState.height,
        transform: 'translate3d(var(--floating-preview-x, 0px), var(--floating-preview-y, 0px), 0)',
      }}
    >
      <div
        data-floating-assistant-drag-handle
        className="flex cursor-move items-center justify-between gap-3 border-b border-[var(--pq-border)] bg-[var(--pq-surface-2)] px-4 py-3"
        onPointerDown={(event) => {
          if ((event.target as HTMLElement).closest('button')) {
            return;
          }

          const panelElement = panelRef.current;
          if (!panelElement) {
            return;
          }
          const domRect = panelElement.getBoundingClientRect();
          const hasLaidOutRect = domRect.width >= MIN_FLOATING_WIDTH && domRect.height >= MIN_FLOATING_HEIGHT;
          const startRect = clampRectToViewport({
            x: hasLaidOutRect ? domRect.left : panelRectState.x,
            y: hasLaidOutRect ? domRect.top : panelRectState.y,
            width: hasLaidOutRect ? domRect.width : panelRectState.width,
            height: hasLaidOutRect ? domRect.height : panelRectState.height,
          });
          const startClientX = event.clientX;
          const startClientY = event.clientY;
          paneResizeSession.begin<FloatingAssistantRect>(event, {
            kind: 'floating',
            root: panelElement,
            initial: startRect,
            minDelta: 1,
            cursor: 'move',
            equals: (left, right) =>
              left.x === right.x &&
              left.y === right.y &&
              left.width === right.width &&
              left.height === right.height,
            resolve: (moveEvent) => clampRectToViewport({
              ...startRect,
              x: startRect.x + moveEvent.clientX - startClientX,
              y: startRect.y + moveEvent.clientY - startClientY,
            }),
            preview: (next) => {
              panelElement.style.setProperty('--floating-preview-x', `${next.x - startRect.x}px`);
              panelElement.style.setProperty('--floating-preview-y', `${next.y - startRect.y}px`);
            },
            commit: (next) => {
              const committed = clampRectToViewport(next);
              panelElement.style.left = `${committed.x}px`;
              panelElement.style.top = `${committed.y}px`;
              panelElement.style.width = `${committed.width}px`;
              panelElement.style.height = `${committed.height}px`;
              panelElement.style.removeProperty('--floating-preview-x');
              panelElement.style.removeProperty('--floating-preview-y');
              if (
                committed.x === startRect.x &&
                committed.y === startRect.y &&
                committed.width === startRect.width &&
                committed.height === startRect.height
              ) {
                latestRectRef.current = startRect;
                return;
              }
              latestRectRef.current = committed;
              setPanelRectState(committed);
              persistFloatingAssistantRect(committed);
              persistedRectRef.current = committed;
            },
            cancel: () => {
              panelElement.style.removeProperty('--floating-preview-x');
              panelElement.style.removeProperty('--floating-preview-y');
              const restored = clampRectToViewport(startRect);
              panelElement.style.left = `${restored.x}px`;
              panelElement.style.top = `${restored.y}px`;
              panelElement.style.width = `${restored.width}px`;
              panelElement.style.height = `${restored.height}px`;
              latestRectRef.current = restored;
              if (!sameFloatingAssistantRect(restored, persistedRectRef.current)) {
                setPanelRectState(restored);
                persistFloatingAssistantRect(restored);
                persistedRectRef.current = restored;
              }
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
