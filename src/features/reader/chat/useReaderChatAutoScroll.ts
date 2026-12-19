import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { isPaneResizeActive, RESIZE_END_EVENT } from '../../../ui/paneResizeSession';
import { isNearScrollBottom } from './chatHelpers';

interface ChatAutoScrollMessage {
  id: string;
}

export function useReaderChatAutoScroll({
  scrollRef,
  contentRef,
  messages,
  loading,
  selectedSessionId,
}: {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  messages: ReadonlyArray<ChatAutoScrollMessage>;
  loading: boolean;
  selectedSessionId: string;
}) {
  const shouldStickToBottomRef = useRef(true);
  const autoScrollFrameRef = useRef(0);
  const pendingAutoScrollRef = useRef(false);
  const previousLastMessageIdRef = useRef<string | null>(null);

  const handleStreamingContentChange = useCallback(() => {
    if (isPaneResizeActive()) {
      pendingAutoScrollRef.current = true;
      return;
    }

    const scrollElement = scrollRef.current;
    if (!scrollElement) {
      return;
    }
    if (!shouldStickToBottomRef.current && !isNearScrollBottom(scrollElement)) {
      return;
    }

    shouldStickToBottomRef.current = true;
    pendingAutoScrollRef.current = false;
    if (autoScrollFrameRef.current) {
      return;
    }
    autoScrollFrameRef.current = window.requestAnimationFrame(() => {
      autoScrollFrameRef.current = 0;
      const nextScrollElement = scrollRef.current;
      if (!nextScrollElement) {
        return;
      }
      if (isPaneResizeActive()) {
        pendingAutoScrollRef.current = true;
        return;
      }
      if (!shouldStickToBottomRef.current && !isNearScrollBottom(nextScrollElement)) {
        return;
      }

      shouldStickToBottomRef.current = true;
      nextScrollElement.scrollTop = nextScrollElement.scrollHeight;
    });
  }, [scrollRef]);

  const markScroll = useCallback((element: HTMLElement) => {
    shouldStickToBottomRef.current = isNearScrollBottom(element);
  }, []);

  const stickToBottomOnUserScroll = useCallback((deltaY: number) => {
    if (deltaY < 0) {
      shouldStickToBottomRef.current = false;
    }
  }, []);

  useEffect(() => {
    const finishPaneResize = () => {
      if (!pendingAutoScrollRef.current || isPaneResizeActive()) {
        return;
      }
      pendingAutoScrollRef.current = false;
      handleStreamingContentChange();
    };
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
    return () => {
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
      if (autoScrollFrameRef.current) {
        window.cancelAnimationFrame(autoScrollFrameRef.current);
        autoScrollFrameRef.current = 0;
      }
      pendingAutoScrollRef.current = false;
    };
  }, [handleStreamingContentChange]);

  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === 'undefined') return undefined;
    let pending = false;
    const keepBottomOnResize = () => {
      if (isPaneResizeActive()) {
        pending = true;
        return;
      }
      handleStreamingContentChange();
    };
    const observer = new ResizeObserver(keepBottomOnResize);
    observer.observe(content);
    const finishPaneResize = () => {
      if (!pending) return;
      pending = false;
      keepBottomOnResize();
    };
    window.addEventListener(RESIZE_END_EVENT, finishPaneResize);
    return () => {
      observer.disconnect();
      window.removeEventListener(RESIZE_END_EVENT, finishPaneResize);
    };
  }, [contentRef, handleStreamingContentChange, messages.length, scrollRef, selectedSessionId]);

  useEffect(() => {
    const lastMessageId = messages[messages.length - 1]?.id ?? null;
    const lastMessageChanged = previousLastMessageIdRef.current !== lastMessageId;
    previousLastMessageIdRef.current = lastMessageId;
    if (lastMessageChanged) {
      shouldStickToBottomRef.current = true;
    }
    handleStreamingContentChange();
  }, [handleStreamingContentChange, loading, messages]);

  return { handleStreamingContentChange, markScroll, stickToBottomOnUserScroll };
}
