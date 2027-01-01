import { useCallback, useEffect, useRef, useState } from 'react';
import type { TextSelectionPayload } from '../../../types/reader';
import {
  getScopedSelectionPayload,
  hasActiveTextSelection,
  selectionBelongsToContainer,
} from '../pdfPageDomUtils';
import type { AnnotationEditorTool } from '../PdfViewerToolbar';

const PDF_SELECTION_COMMIT_RETRY_DELAYS = [48, 120, 240, 420];

type MutableRef<T> = { current: T };
type BooleanStateSetter = (value: boolean | ((current: boolean) => boolean)) => void;

interface UsePdfSelectionOptions {
  active: boolean;
  activeRef: MutableRef<boolean>;
  containerRef: MutableRef<HTMLDivElement | null>;
  editorToolRef: MutableRef<AnnotationEditorTool>;
  onTextSelect?: (selection: TextSelectionPayload) => void;
}

function setBooleanStateIfChanged(setter: BooleanStateSetter, value: boolean) {
  setter((current) => (current === value ? current : value));
}

export function usePdfSelection({
  active,
  activeRef,
  containerRef,
  editorToolRef,
  onTextSelect,
}: UsePdfSelectionOptions) {
  const [hasLiveTextSelection, setHasLiveTextSelection] = useState(false);
  const selectionStartedInsideRef = useRef(false);
  const isPointerSelectingRef = useRef(false);
  const selectionCommitTimerRef = useRef<number | null>(null);
  const selectionCommitAttemptRef = useRef(0);
  const pendingBlockSelectTimerRef = useRef<number | null>(null);
  const lastSelectionRef = useRef<{ text: string; emittedAt: number } | null>(null);
  const onTextSelectRef = useRef(onTextSelect);
  onTextSelectRef.current = onTextSelect;
  const hasOnTextSelect = Boolean(onTextSelect);

  const clearSelectionCommitTimer = useCallback(() => {
    if (selectionCommitTimerRef.current !== null) {
      window.clearTimeout(selectionCommitTimerRef.current);
      selectionCommitTimerRef.current = null;
    }

    selectionCommitAttemptRef.current = 0;
  }, []);

  const clearPendingBlockSelect = useCallback(() => {
    if (pendingBlockSelectTimerRef.current !== null) {
      window.clearTimeout(pendingBlockSelectTimerRef.current);
      pendingBlockSelectTimerRef.current = null;
    }
  }, []);

  const emitSelectedText = useCallback(() => {
    const callback = onTextSelectRef.current;
    if (!activeRef.current || !callback || editorToolRef.current !== 'none') {
      return false;
    }

    const selection = getScopedSelectionPayload(containerRef.current);

    if (!selection) {
      lastSelectionRef.current = null;
      return false;
    }

    const now = Date.now();

    if (
      lastSelectionRef.current &&
      lastSelectionRef.current.text === selection.text &&
      now - lastSelectionRef.current.emittedAt < 250
    ) {
      return true;
    }

    lastSelectionRef.current = {
      text: selection.text,
      emittedAt: now,
    };
    callback(selection);
    return true;
  }, [activeRef, containerRef, editorToolRef]);

  const scheduleSelectionCommit = useCallback(
    (delay = PDF_SELECTION_COMMIT_RETRY_DELAYS[0], attempt = 0) => {
      if (!active || !onTextSelectRef.current || editorToolRef.current !== 'none') {
        return;
      }

      if (selectionCommitTimerRef.current !== null) {
        window.clearTimeout(selectionCommitTimerRef.current);
        selectionCommitTimerRef.current = null;
      }

      selectionCommitAttemptRef.current = attempt;
      selectionCommitTimerRef.current = window.setTimeout(() => {
        selectionCommitTimerRef.current = null;
        const committed = emitSelectedText();

        if (committed) {
          selectionCommitAttemptRef.current = 0;
          return;
        }

        const nextAttempt = selectionCommitAttemptRef.current + 1;
        const nextDelay = PDF_SELECTION_COMMIT_RETRY_DELAYS[nextAttempt];

        if (
          nextDelay !== undefined &&
          hasActiveTextSelection() &&
          editorToolRef.current === 'none' &&
          activeRef.current
        ) {
          scheduleSelectionCommit(nextDelay, nextAttempt);
          return;
        }

        selectionCommitAttemptRef.current = 0;
      }, delay);
    },
    [active, activeRef, editorToolRef, emitSelectedText],
  );

  useEffect(
    () => () => {
      clearSelectionCommitTimer();
      clearPendingBlockSelect();
    },
    [clearPendingBlockSelect, clearSelectionCommitTimer],
  );

  useEffect(() => {
    if (!active || !hasOnTextSelect) {
      return undefined;
    }

    const isEventInsideContainer = (event: Event) => {
      const container = containerRef.current;
      const target = event.target;

      return Boolean(container && target instanceof Node && container.contains(target));
    };

    const handleSelectionStart = (event: MouseEvent | PointerEvent) => {
      if (typeof event.button === 'number' && event.button !== 0) {
        return;
      }
      if (event.type === 'mousedown' && isPointerSelectingRef.current) {
        return;
      }

      const selectionInside = isEventInsideContainer(event);
      selectionStartedInsideRef.current = selectionInside;

      if (selectionInside) {
        isPointerSelectingRef.current = true;
        clearPendingBlockSelect();
        clearSelectionCommitTimer();
      }
    };

    const handlePointerSelectionCommit = (event: MouseEvent | PointerEvent) => {
      const wasSelecting = isPointerSelectingRef.current;
      const shouldReadSelection =
        selectionStartedInsideRef.current || wasSelecting || isEventInsideContainer(event);

      selectionStartedInsideRef.current = false;
      isPointerSelectingRef.current = false;

      if (editorToolRef.current !== 'none') {
        return;
      }

      if (!shouldReadSelection) {
        return;
      }

      clearPendingBlockSelect();
      scheduleSelectionCommit();
    };

    const handleSelectionInterrupt = () => {
      if (!isPointerSelectingRef.current && !selectionStartedInsideRef.current) {
        return;
      }

      selectionStartedInsideRef.current = false;
      isPointerSelectingRef.current = false;
    };

    const handleKeyboardSelectionCommit = (event: KeyboardEvent) => {
      if (editorToolRef.current !== 'none') {
        return;
      }

      if (!isEventInsideContainer(event)) {
        return;
      }

      scheduleSelectionCommit();
    };

    const handleSelectionChange = () => {
      const selectionInside = selectionBelongsToContainer(containerRef.current);
      const activeSelectionInside = selectionInside && hasActiveTextSelection();
      setBooleanStateIfChanged(
        setHasLiveTextSelection,
        activeSelectionInside,
      );

      if (editorToolRef.current !== 'none') {
        return;
      }

      if (activeSelectionInside) {
        clearPendingBlockSelect();
        if (isPointerSelectingRef.current) {
          // 鼠标/指针拖拽划词过程中暂缓自动提交，等 pointerup/mouseup 松手后再触发。
          return;
        }
        scheduleSelectionCommit(180);
        return;
      }

      if (!selectionStartedInsideRef.current && !selectionInside) {
        return;
      }

      clearPendingBlockSelect();
    };

    document.addEventListener('pointerdown', handleSelectionStart);
    document.addEventListener('mousedown', handleSelectionStart);
    document.addEventListener('pointerup', handlePointerSelectionCommit);
    document.addEventListener('mouseup', handlePointerSelectionCommit);
    document.addEventListener('pointercancel', handleSelectionInterrupt);
    document.addEventListener('keyup', handleKeyboardSelectionCommit);
    document.addEventListener('selectionchange', handleSelectionChange);
    window.addEventListener('blur', handleSelectionInterrupt);

    return () => {
      selectionStartedInsideRef.current = false;
      isPointerSelectingRef.current = false;
      setBooleanStateIfChanged(setHasLiveTextSelection, false);
      document.removeEventListener('pointerdown', handleSelectionStart);
      document.removeEventListener('mousedown', handleSelectionStart);
      document.removeEventListener('pointerup', handlePointerSelectionCommit);
      document.removeEventListener('mouseup', handlePointerSelectionCommit);
      document.removeEventListener('pointercancel', handleSelectionInterrupt);
      document.removeEventListener('keyup', handleKeyboardSelectionCommit);
      document.removeEventListener('selectionchange', handleSelectionChange);
      window.removeEventListener('blur', handleSelectionInterrupt);
    };
  }, [active, clearPendingBlockSelect, clearSelectionCommitTimer, containerRef, editorToolRef, hasOnTextSelect, scheduleSelectionCommit]);

  return {
    clearPendingBlockSelect,
    clearSelectionCommitTimer,
    hasLiveTextSelection,
    pendingBlockSelectTimerRef,
    scheduleSelectionCommit,
    setHasLiveTextSelection,
  };
}
