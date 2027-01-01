import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '../../../ui/toast';

const READER_TOAST_DEDUP_WINDOW_MS = 1500;
function isTransientReaderStatusMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return true;
  if (
    /^(?:正在|批量.+中[:：]|Checking\b|Parsing\b|Preparing\b|Translating\b|Testing\b|Loading\b|Indexing\b|Running\b)/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return /(?:\.\.\.|…)$/.test(trimmed);
}

function isStatusAlreadyToastedBySubHook(message: string): boolean {
  return /(?:均与当前解析\/清洗结果一致，无需刷新|all match current parsed\/cleaned content; no refresh needed)/i.test(
    message,
  );
}

function resolveReaderStatusToastTone(message: string): 'error' | 'success' | 'info' {
  if (
    /(?:失败|错误|无法|缺少|没有找到|不可用|\bfailed\b|\berror\b|\bcannot\b|\bcould not\b|\bmissing\b|\bno openable\b|\bno paper\b|\bno usable\b)/i.test(
      message,
    )
  ) {
    return 'error';
  }
  if (
    /(?:完成|成功|已导出|已更新|已纳入|已复用|已选择|已找到|已提交|已读取|已附加|\bfinished\b|\bcomplete\b|\bcompleted\b|\bconnected\b|\bexported\b|\bupdated\b|\bindexed\b|\breused\b|\bselected\b|\bfound\b|\bsubmitted\b|\bloaded\b|\battached\b|\bcompacted\b|\badopted\b)/i.test(
      message,
    )
  ) {
    return 'success';
  }
  return 'info';
}

export function useReaderFeedbackState() {
  const [statusMessage, setStatusMessageState] = useState('');
  const [error, setErrorState] = useState('');
  const [statusSeq, setStatusSeq] = useState(0);
  const [errorSeq, setErrorSeq] = useState(0);
  const recentlyToastedBySubHookRef = useRef<Map<string, number>>(new Map());
  const lastBridgedToastRef = useRef<{ kind: 'error' | 'status'; message: string; at: number } | null>(null);

  const markFeedbackAlreadyToasted = useCallback((message: string) => {
    const trimmed = message.trim();
    if (!trimmed) return;
    const now = Date.now();
    const map = recentlyToastedBySubHookRef.current;
    map.set(trimmed, now);
    for (const [key, timestamp] of map.entries()) {
      if (now - timestamp > 2500) {
        map.delete(key);
      }
    }
  }, []);

  const setStatusMessage = useCallback((value: string) => {
    setStatusMessageState(value);
    if (value.trim()) {
      setStatusSeq((seq) => seq + 1);
    }
  }, []);

  const setError = useCallback((value: string) => {
    setErrorState(value);
    if (value.trim()) {
      setErrorSeq((seq) => seq + 1);
    }
  }, []);

  return { statusMessage, error, setStatusMessage, setError, markFeedbackAlreadyToasted, statusSeq, errorSeq, recentlyToastedBySubHookRef, lastBridgedToastRef };
}

export function useReaderToastFeedback(feedback: ReturnType<typeof useReaderFeedbackState>, configLoadError: string) {
  const { statusMessage, error, statusSeq, errorSeq, recentlyToastedBySubHookRef, lastBridgedToastRef } = feedback;
  // R3 & S3：将 Reader 级错误与关键终态状态桥接到全局 toast（位于设置弹窗之上），
  // 避免重复弹屏，彻底消除 statusMessage / error 丢弃黑洞。
  useEffect(() => {
    const normalized = error.trim();
    if (!normalized || errorSeq === 0) {
      return;
    }
    if (configLoadError.trim() && normalized === configLoadError.trim()) {
      return;
    }
    const now = Date.now();
    const subHookAt = recentlyToastedBySubHookRef.current.get(normalized);
    if (subHookAt !== undefined && now - subHookAt < 2500) {
      return;
    }
    const previous = lastBridgedToastRef.current;
    if (previous && previous.message === normalized && now - previous.at < READER_TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    lastBridgedToastRef.current = { kind: 'error', message: normalized, at: now };
    toast.error(normalized, { key: 'reader-error' });
  }, [configLoadError, error, errorSeq, lastBridgedToastRef, recentlyToastedBySubHookRef]);

  useEffect(() => {
    const normalized = statusMessage.trim();
    if (!normalized || statusSeq === 0) {
      return;
    }
    if (normalized === error.trim()) {
      return;
    }
    if (configLoadError.trim() && normalized === configLoadError.trim()) {
      return;
    }
    if (isTransientReaderStatusMessage(normalized) || isStatusAlreadyToastedBySubHook(normalized)) {
      return;
    }
    const now = Date.now();
    const subHookAt = recentlyToastedBySubHookRef.current.get(normalized);
    if (subHookAt !== undefined && now - subHookAt < 2500) {
      return;
    }
    const previous = lastBridgedToastRef.current;
    if (previous && previous.message === normalized && now - previous.at < READER_TOAST_DEDUP_WINDOW_MS) {
      return;
    }
    lastBridgedToastRef.current = { kind: 'status', message: normalized, at: now };
    const tone = resolveReaderStatusToastTone(normalized);
    if (tone === 'error') {
      toast.error(normalized, { key: 'reader-status' });
    } else if (tone === 'success') {
      toast.success(normalized, { key: 'reader-status' });
    } else {
      toast.info(normalized, { key: 'reader-status' });
    }
  }, [configLoadError, error, lastBridgedToastRef, recentlyToastedBySubHookRef, statusMessage, statusSeq]);
}
