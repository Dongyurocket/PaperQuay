import { memo, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { AssistantSidebar } from './AssistantSidebar';
import { resolveSidebarEffectivePanel, shouldRenderAssistantSidebar } from './readerDetachedSidebar';
import { isPaneResizeActive, RESIZE_END_EVENT, usePaneResizeSession } from '../../ui/paneResizeSession';
import { clampAssistantPanelWidthToMainWidth, syncAssistantPanelWidthToHost } from './readerWorkspaceShared';
import { useReaderLayoutStore } from '../../stores/useReaderLayoutStore';
import { useReaderQaBridgeStore } from '../../stores/useReaderQaBridgeStore';

interface ActiveAssistantSidebarProps {
  tabId: string;
  workspaceActive: boolean;
  readerMainRef: RefObject<HTMLDivElement | null>;
  l: (zh: string, en: string) => string;
  onDetach?: () => void;
  onAttachBack?: () => void;
}

export const ActiveAssistantSidebar = memo(function ActiveAssistantSidebar({
  tabId,
  workspaceActive,
  readerMainRef,
  l,
  onDetach,
  onAttachBack,
}: ActiveAssistantSidebarProps) {
  const assistantSidebarProps = useReaderQaBridgeStore((state) =>
    workspaceActive && tabId ? state.bridges[tabId] ?? null : null,
  );
  const readerAssistantDetached = useReaderLayoutStore((state) => state.assistantDetached);
  const readerAssistantPanelWidth = useReaderLayoutStore((state) => state.assistantPanelWidth);
  const setReaderAssistantPanelWidth = useReaderLayoutStore((state) => state.setAssistantPanelWidth);
  const persistReaderAssistantPanelWidth = useReaderLayoutStore((state) => state.persistAssistantPanelWidth);
  const latestAssistantPanelWidthRef = useRef(readerAssistantPanelWidth);
  const latestMainWidthRef = useRef(0);
  latestAssistantPanelWidthRef.current = readerAssistantPanelWidth;
  const startAssistantPanelResize = usePaneResizeSession();

  const showSidebar = shouldRenderAssistantSidebar(Boolean(assistantSidebarProps));
  const effectiveAssistantPanel = assistantSidebarProps
    ? resolveSidebarEffectivePanel(assistantSidebarProps.activePanel, readerAssistantDetached)
    : null;

  useLayoutEffect(() => {
    const main = readerMainRef.current;
    if (!main) return;
    const mainRect = main.getBoundingClientRect();
    if (mainRect.width > 0) {
      latestMainWidthRef.current = mainRect.width;
    }
    const committedWidth = mainRect.width > 0
      ? clampAssistantPanelWidthToMainWidth(readerAssistantPanelWidth, mainRect.width)
      : readerAssistantPanelWidth;
    main.style.setProperty(
      '--assistant-committed-width',
      `${committedWidth}px`,
    );
  }, [readerAssistantPanelWidth, readerMainRef]);

  useEffect(() => {
    const root = readerMainRef.current;
    return () => {
      root?.style.removeProperty('--assistant-committed-width');
    };
  }, [readerMainRef]);

  useEffect(() => {
    const main = readerMainRef.current;
    if (!main) return undefined;
    const syncToHostWidth = () => {
      const mainRect = main.getBoundingClientRect();
      if (mainRect.width > 0) {
        latestMainWidthRef.current = mainRect.width;
      }
      syncAssistantPanelWidthToHost({
        currentWidth: latestAssistantPanelWidthRef.current,
        hostWidth: mainRect.width,
        resizing: isPaneResizeActive(),
        onClamp: (nextWidth) => {
          main.style.setProperty('--assistant-committed-width', `${nextWidth}px`);
          latestAssistantPanelWidthRef.current = nextWidth;
          setReaderAssistantPanelWidth(nextWidth);
          persistReaderAssistantPanelWidth();
        },
      });
    };

    syncToHostWidth();
    window.addEventListener('resize', syncToHostWidth);
    window.addEventListener(RESIZE_END_EVENT, syncToHostWidth);
    return () => {
      window.removeEventListener('resize', syncToHostWidth);
      window.removeEventListener(RESIZE_END_EVENT, syncToHostWidth);
    };
  }, [
    persistReaderAssistantPanelWidth,
    readerMainRef,
    setReaderAssistantPanelWidth,
  ]);

  const handleAssistantPanelResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const main = readerMainRef.current;
    const mainRect = main?.getBoundingClientRect();
    if (!main || !mainRect || mainRect.width <= 0) return;
    latestMainWidthRef.current = mainRect.width;
    const initialWidth = clampAssistantPanelWidthToMainWidth(
      latestAssistantPanelWidthRef.current,
      mainRect.width,
    );
    if (initialWidth !== latestAssistantPanelWidthRef.current) {
      main.style.setProperty('--assistant-committed-width', `${initialWidth}px`);
      latestAssistantPanelWidthRef.current = initialWidth;
      setReaderAssistantPanelWidth(initialWidth);
      persistReaderAssistantPanelWidth();
    }
    const refreshCurrentMainWidth = () => {
      const currentRect = main.getBoundingClientRect();
      if (currentRect.width > 0) {
        latestMainWidthRef.current = currentRect.width;
      }
      return latestMainWidthRef.current > 0
        ? latestMainWidthRef.current
        : mainRect.width;
    };
    const separator = main.querySelector<HTMLElement>('[data-assistant-resize-separator]');
    const resizeFill = main.querySelector<HTMLElement>('[data-assistant-resize-fill]');
    const assistantContent = main.querySelector<HTMLElement>('[data-assistant-content-size]');
    const frozenContentWidth = assistantContent?.getBoundingClientRect().width ?? 0;
    let fillMode: 'expand' | 'shrink' | null = null;
    const clearPreview = () => {
      if (resizeFill) {
        resizeFill.style.transform = 'scaleX(0)';
        resizeFill.style.removeProperty('background');
      }
      separator?.style.removeProperty('transform');
      fillMode = null;
    };
    startAssistantPanelResize.begin<number>(event, {
      kind: 'assistant',
      root: main,
      initial: initialWidth,
      onStart: () => {
        if (separator) separator.style.transform = 'translate3d(0px, 0, 0)';
      },
      resolve: (moveEvent) =>
        clampAssistantPanelWidthToMainWidth(
          initialWidth + event.clientX - moveEvent.clientX,
          latestMainWidthRef.current > 0
            ? latestMainWidthRef.current
            : mainRect.width,
        ),
      preview: (nextWidth) => {
        const delta = nextWidth - frozenContentWidth;
        const nextFillMode = delta > 0 ? 'expand' : delta < 0 ? 'shrink' : null;
        if (resizeFill && nextFillMode !== fillMode) {
          resizeFill.style.removeProperty('background');
          fillMode = nextFillMode;
        }
        if (resizeFill && delta > 0) {
          resizeFill.style.transform =
            `translate3d(${8 - delta}px, 0, 0) scaleX(${delta})`;
          resizeFill.style.background = 'var(--pq-surface-1)';
        } else if (resizeFill && delta < 0) {
          resizeFill.style.transform = `translate3d(0px, 0, 0) scaleX(${8 - delta})`;
          resizeFill.style.background = 'var(--pq-bg-secondary)';
        } else if (resizeFill) {
          resizeFill.style.transform = 'scaleX(0)';
        }
        if (separator && frozenContentWidth > 0) {
          separator.style.transform = `translate3d(${frozenContentWidth - nextWidth}px, 0, 0)`;
        }
      },
      commit: (nextWidth) => {
        const committedWidth = clampAssistantPanelWidthToMainWidth(
          nextWidth,
          refreshCurrentMainWidth(),
        );
        main.style.setProperty('--assistant-committed-width', `${committedWidth}px`);
        clearPreview();
        latestAssistantPanelWidthRef.current = committedWidth;
        setReaderAssistantPanelWidth(committedWidth);
        persistReaderAssistantPanelWidth();
      },
      cancel: () => {
        clearPreview();
        const restoredWidth = clampAssistantPanelWidthToMainWidth(
          initialWidth,
          refreshCurrentMainWidth(),
        );
        main.style.setProperty('--assistant-committed-width', `${restoredWidth}px`);
        if (restoredWidth !== latestAssistantPanelWidthRef.current) {
          latestAssistantPanelWidthRef.current = restoredWidth;
          setReaderAssistantPanelWidth(restoredWidth);
          persistReaderAssistantPanelWidth();
        }
      },
    });
  };

  if (!showSidebar || !assistantSidebarProps) {
    return null;
  }

  return (
    <div
      data-assistant-resize-group
      className="relative isolate flex min-h-0 shrink-0 self-stretch"
    >
      <div data-assistant-resize-fill aria-hidden="true" />
      {effectiveAssistantPanel ? (
        <div
          role="separator"
          data-assistant-resize-separator
          aria-orientation="vertical"
          aria-label={l('调整问答侧栏宽度', 'Resize assistant sidebar')}
          onPointerDown={handleAssistantPanelResizeStart}
          className="group relative z-20 ml-auto w-2 shrink-0 cursor-col-resize bg-transparent transition-all duration-200"
        >
          <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[var(--pq-border-strong)] transition-all duration-200 group-hover:w-[3px] group-hover:bg-[var(--pq-accent-bg)]" />
          <div className="absolute left-1/2 top-1/2 h-14 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--pq-surface-3)] transition-all duration-200 group-hover:w-1.5 group-hover:bg-[var(--pq-accent)]" />
        </div>
      ) : null}

      <aside data-assistant-resize-host className="flex min-h-0 shrink-0 self-stretch">
        <AssistantSidebar
          {...assistantSidebarProps}
          panelWidth={readerAssistantPanelWidth}
          chatLayoutMode="compact"
          chatDetached={readerAssistantDetached}
          onDetach={onDetach}
          onAttachBack={readerAssistantDetached ? onAttachBack : undefined}
        />
      </aside>
    </div>
  );
});
