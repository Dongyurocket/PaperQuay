import { useEffect, useRef } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';

export const RESIZING_BODY_CLASS = 'pq-resizing';
export const RESIZE_END_EVENT = 'pq-resize-end';
export const PANE_RESIZING_ATTRIBUTE = 'data-pane-resizing';

export type PaneResizeKind = 'reading' | 'assistant' | 'library' | 'floating' | 'legacy';
export type PaneResizeEndMode = 'commit' | 'cancel';

export interface PaneResizeRoot {
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  removeAttribute(name: string): void;
}

export interface PaneResizeTarget extends EventTarget {
  setPointerCapture?(pointerId: number): void;
  hasPointerCapture?(pointerId: number): boolean;
  releasePointerCapture?(pointerId: number): void;
}

export interface PaneResizeStartEvent {
  button: number;
  pointerId: number;
  currentTarget: PaneResizeTarget;
  clientX: number;
  clientY: number;
  preventDefault(): void;
}

export interface PaneResizeContext<T> {
  initial: T;
  startClientX: number;
  startClientY: number;
  target: PaneResizeTarget;
}

export interface PaneResizeOptions<T> {
  kind: PaneResizeKind;
  initial: T;
  root?: PaneResizeRoot | null;
  resolve: (event: PointerEvent, context: PaneResizeContext<T>) => T;
  clamp?: (value: T) => T;
  equals?: (left: T, right: T) => boolean;
  preview: (value: T) => void;
  commit?: (value: T) => void;
  cancel?: (initial: T) => void;
  onStart?: () => void;
  onEnd?: () => void;
  cursor?: string;
  minDelta?: number;
  coalesce?: boolean;
}

export interface PaneResizeSession {
  begin<T>(
    event: PaneResizeStartEvent | ReactPointerEvent<Element>,
    options: PaneResizeOptions<T>,
  ): PaneResizeEnd | null;
  cancel(): void;
  isActive(): boolean;
}

export type PaneResizeEnd = () => void;

interface PendingValue<T> {
  value: T;
  clientX: number;
  clientY: number;
}

interface ActiveResizeSession {
  finish(mode: PaneResizeEndMode): void;
}

let activeResizeSession: ActiveResizeSession | null = null;

export function getActivePaneResizeKind(): PaneResizeKind | null {
  const root =
    typeof document !== 'undefined' &&
    typeof document.querySelector === 'function'
      ? document.querySelector<HTMLElement>(`[${PANE_RESIZING_ATTRIBUTE}]`)
      : null;
  const value = root?.getAttribute(PANE_RESIZING_ATTRIBUTE);
  return value === 'reading' ||
    value === 'assistant' ||
    value === 'library' ||
    value === 'floating' ||
    value === 'legacy'
    ? value
    : null;
}

export function isPaneResizeActive(): boolean {
  return (
    activeResizeSession !== null ||
    (typeof document !== 'undefined' &&
      Boolean(document.body?.classList?.contains(RESIZING_BODY_CLASS)))
  );
}

export function waitForPaneResizeEnd(): Promise<void> {
  if (
    !isPaneResizeActive() ||
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const finish = () => {
      window.removeEventListener(RESIZE_END_EVENT, finish);
      resolve();
    };
    window.addEventListener(RESIZE_END_EVENT, finish, { once: true });
  });
}

function requestFrame(callback: FrameRequestCallback): number {
  if (typeof requestAnimationFrame === 'function') {
    return requestAnimationFrame(callback);
  }
  return globalThis.setTimeout(() => callback(performance.now()), 16) as unknown as number;
}

function cancelFrame(handle: number): void {
  if (typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle);
    return;
  }
  globalThis.clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
}

function sameValue<T>(
  left: T,
  right: T,
  equals: PaneResizeOptions<T>['equals'],
): boolean {
  return equals ? equals(left, right) : Object.is(left, right);
}

export function createPaneResizeSession(): PaneResizeSession {
  let active: ActiveResizeSession | null = null;

  return {
    begin<T>(
      event: PaneResizeStartEvent | ReactPointerEvent<Element>,
      options: PaneResizeOptions<T>,
    ): PaneResizeEnd | null {
      if (event.button !== 0) {
        return null;
      }

      active?.finish('commit');
      activeResizeSession?.finish('commit');

      event.preventDefault();

      const target = event.currentTarget;
      const { pointerId } = event;
      const body = document.body;
      const cursor = options.cursor ?? 'col-resize';
      const canCreateOverlay =
        typeof document.createElement === 'function' &&
        typeof body.appendChild === 'function';
      const overlay = canCreateOverlay ? document.createElement('div') : null;
      if (overlay) {
        overlay.setAttribute('data-pane-resize-overlay', '');
        overlay.setAttribute('aria-hidden', 'true');
        overlay.style.position = 'fixed';
        overlay.style.inset = '0';
        overlay.style.zIndex = '2147483000';
        overlay.style.cursor = cursor;
        overlay.style.background = 'transparent';
        overlay.style.pointerEvents = 'auto';
        overlay.style.touchAction = 'none';
        overlay.style.userSelect = 'none';
        body.appendChild(overlay);
      }
      const previousUserSelect = overlay ? '' : body.style.userSelect;
      const previousCursor = overlay ? '' : body.style.cursor;
      const hadBodyResizingClass = body.classList.contains(RESIZING_BODY_CLASS);
      const root = options.root ?? null;
      const previousRootResizing = root?.getAttribute(PANE_RESIZING_ATTRIBUTE) ?? null;
      const coalesce = options.coalesce !== false;
      const minDelta = Math.max(0, options.minDelta ?? 1);
      const initial = options.initial;
      const context: PaneResizeContext<T> = {
        initial,
        startClientX: event.clientX,
        startClientY: event.clientY,
        target,
      };
      let ended = false;
      let frame = 0;
      let lastPreviewValue = initial;
      let lastAppliedClientX = event.clientX;
      let lastAppliedClientY = event.clientY;
      let pending: PendingValue<T> | null = null;
      let previewed = false;
      let meaningfulInput = false;

      const clampValue = (value: T) =>
        options.clamp ? options.clamp(value) : value;

      const applyPreview = (candidate: PendingValue<T>) => {
        if (pending === candidate) {
          pending = null;
        }
        if (sameValue(candidate.value, lastPreviewValue, options.equals)) {
          return;
        }
        lastPreviewValue = candidate.value;
        lastAppliedClientX = candidate.clientX;
        lastAppliedClientY = candidate.clientY;
        previewed = true;
        options.preview(candidate.value);
      };

      const flushFrame = () => {
        frame = 0;
        if (ended || !pending) {
          return;
        }
        applyPreview(pending);
      };

      const schedulePreview = (candidate: PendingValue<T>) => {
        pending = candidate;
        if (coalesce) {
          if (!frame) {
            frame = requestFrame(flushFrame);
          }
          return;
        }
        applyPreview(candidate);
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        if (ended || moveEvent.pointerId !== pointerId) {
          return;
        }

        if (moveEvent.buttons === 0) {
          finish('commit');
          return;
        }

        const distance = Math.hypot(
          moveEvent.clientX - lastAppliedClientX,
          moveEvent.clientY - lastAppliedClientY,
        );
        if (distance < minDelta) {
          return;
        }

        meaningfulInput = true;
        const value = clampValue(options.resolve(moveEvent, context));
        if (sameValue(value, lastPreviewValue, options.equals)) {
          pending = null;
          if (frame) {
            cancelFrame(frame);
            frame = 0;
          }
          lastAppliedClientX = moveEvent.clientX;
          lastAppliedClientY = moveEvent.clientY;
          return;
        }
        schedulePreview({
          value,
          clientX: moveEvent.clientX,
          clientY: moveEvent.clientY,
        });
      };

      const handleKeyDown = (keyEvent: KeyboardEvent) => {
        if (!ended && keyEvent.key === 'Escape') {
          keyEvent.preventDefault();
          keyEvent.stopPropagation();
          finish('cancel');
        }
      };

      const cleanup = () => {
        if (frame) {
          cancelFrame(frame);
          frame = 0;
        }
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handleCommit);
        window.removeEventListener('pointercancel', handleCommit);
        window.removeEventListener('blur', handleCommit);
        window.removeEventListener('keydown', handleKeyDown, true);
        target.removeEventListener('lostpointercapture', handleCommit);
        try {
          if (target.hasPointerCapture?.(pointerId)) {
            target.releasePointerCapture?.(pointerId);
          }
        } catch {
          // 指针已失效（元素卸载等），忽略。
        }
        if (!hadBodyResizingClass) {
          body.classList.remove(RESIZING_BODY_CLASS);
        }
        if (overlay) {
          overlay.remove();
        } else {
          body.style.userSelect = previousUserSelect;
          body.style.cursor = previousCursor;
        }
        if (root) {
          if (previousRootResizing === null) {
            root.removeAttribute(PANE_RESIZING_ATTRIBUTE);
          } else {
            root.setAttribute(PANE_RESIZING_ATTRIBUTE, previousRootResizing);
          }
        }
        if (active === controller) {
          active = null;
        }
        if (activeResizeSession === controller) {
          activeResizeSession = null;
        }
      };

      const finish = (mode: PaneResizeEndMode) => {
        if (ended) {
          return;
        }

        ended = true;
        const finalPending = pending;
        let failure: { error: unknown } | null = null;
        const run = (callback: () => void) => {
          try {
            callback();
          } catch (error) {
            if (!failure) {
              failure = { error };
            }
          }
        };

        if (mode === 'commit' && finalPending) {
          run(() => applyPreview(finalPending));
        }
        if (mode === 'commit') {
          if (meaningfulInput || previewed) {
            run(() => options.commit?.(lastPreviewValue));
          }
        } else if (options.cancel) {
          run(() => options.cancel?.(initial));
        } else if (previewed) {
          run(() => options.preview(initial));
        }
        run(cleanup);
        run(() => options.onEnd?.());
        window.dispatchEvent(new Event(RESIZE_END_EVENT));
        if (failure) {
          throw (failure as { error: unknown }).error;
        }
      };

      const handleCommit = (endEvent?: Event) => {
        const eventPointerId = (endEvent as PointerEvent | undefined)?.pointerId;
        if (typeof eventPointerId === 'number' && eventPointerId !== pointerId) {
          return;
        }
        finish('commit');
      };

      const controller: ActiveResizeSession = { finish };

      try {
        target.setPointerCapture?.(pointerId);
      } catch {
        // 捕获不可用时仍能工作：指针未经过 iframe 时事件照常冒泡到 window。
      }

      if (!overlay) {
        body.style.userSelect = 'none';
        body.style.cursor = cursor;
      }
      body.classList.add(RESIZING_BODY_CLASS);
      if (root) {
        root.setAttribute(PANE_RESIZING_ATTRIBUTE, options.kind);
      }

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handleCommit);
      window.addEventListener('pointercancel', handleCommit);
      window.addEventListener('blur', handleCommit);
      window.addEventListener('keydown', handleKeyDown, true);
      target.addEventListener('lostpointercapture', handleCommit);

      active = controller;
      activeResizeSession = controller;
      try {
        options.onStart?.();
      } catch (error) {
        cleanup();
        throw error;
      }

      return () => finish('commit');
    },
    cancel() {
      active?.finish('cancel');
    },
    isActive() {
      return active !== null;
    },
  };
}

export function usePaneResizeSession(): PaneResizeSession {
  const sessionRef = useRef<PaneResizeSession | null>(null);
  if (!sessionRef.current) {
    sessionRef.current = createPaneResizeSession();
  }

  useEffect(() => {
    const session = sessionRef.current;
    return () => {
      session?.cancel();
    };
  }, []);

  return sessionRef.current;
}

export interface PointerDragResizeOptions {
  onStart?: () => void;
  onMove: (event: PointerEvent) => void;
  onEnd?: () => void;
  cursor?: string;
}

export function startPointerDrag(
  event: ReactPointerEvent<Element>,
  { onStart, onMove, onEnd, cursor = 'col-resize' }: PointerDragResizeOptions,
): PaneResizeEnd | null {
  if (event.button !== 0) {
    return null;
  }

  return createPaneResizeSession().begin<PointerEvent>(event, {
    kind: 'legacy',
    initial: event.nativeEvent,
    resolve: (moveEvent) => moveEvent,
    equals: () => false,
    minDelta: 0,
    coalesce: false,
    preview: (moveEvent) => onMove(moveEvent),
    onStart,
    onEnd,
    cursor,
  });
}

export function usePointerDragResize(): (
  event: ReactPointerEvent<Element>,
  options: PointerDragResizeOptions,
) => PaneResizeEnd | null {
  const session = usePaneResizeSession();
  return (event, options) => session.begin<PointerEvent>(event, {
    kind: 'legacy',
    initial: event.nativeEvent,
    resolve: (moveEvent) => moveEvent,
    equals: () => false,
    minDelta: 0,
    coalesce: false,
    preview: (moveEvent) => options.onMove(moveEvent),
    onStart: options.onStart,
    onEnd: options.onEnd,
    cursor: options.cursor,
  });
}
