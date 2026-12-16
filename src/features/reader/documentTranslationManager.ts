import { invoke } from '../../platform/electron/core.ts';
import { removeBackgroundTask } from '../../services/backgroundTasks.ts';

export type CancelBackendTranslationFn = (requestId: string) => Promise<unknown> | void;

export interface ActiveDocumentTranslationRecord {
  taskId: string;
  documentKey: string;
  controller: AbortController;
  requestIds: Set<string>;
  onCancel?: () => void;
  cancelBackend?: CancelBackendTranslationFn;
}

export interface RegisterActiveDocumentTranslationOptions {
  taskId: string;
  documentKey: string;
  controller: AbortController;
  requestIds?: Iterable<string>;
  onCancel?: () => void;
  cancelBackend?: CancelBackendTranslationFn;
}

type UnloadEventTarget = Pick<Window, 'addEventListener' | 'removeEventListener'>;

const activeDocumentTranslations = new Map<string, ActiveDocumentTranslationRecord>();
let boundUnloadTarget: UnloadEventTarget | null = null;

/**
 * 尽力通知主进程中止指定翻译请求（Electron 不可用或请求已结束时静默忽略）。
 */
export async function cancelOpenAiTranslation(requestId: string): Promise<void> {
  const normalized = requestId.trim();

  if (!normalized || typeof window === 'undefined' || !window.paperquay?.invoke) {
    return;
  }

  try {
    await invoke('translate_cancel', { requestId: normalized });
  } catch {
    // 尽力取消：主进程侧可能已完成或桥接已卸载。
  }
}

function invokeBestEffortBackendCancel(
  requestId: string,
  cancelBackend?: CancelBackendTranslationFn,
): void {
  const normalized = requestId.trim();

  if (!normalized) {
    return;
  }

  try {
    const result = (cancelBackend ?? cancelOpenAiTranslation)(normalized);

    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // 尽力取消，不阻断其余任务的清理。
  }
}

function abortRecord(
  record: ActiveDocumentTranslationRecord,
  options: { invokeOnCancel: boolean; removeTask: boolean },
): void {
  if (options.invokeOnCancel && record.onCancel) {
    try {
      record.onCancel();
    } catch {
      // UI 回调失败不得阻断付费请求的中止。
    }
  }

  if (!record.controller.signal.aborted) {
    record.controller.abort();
  }

  for (const requestId of record.requestIds) {
    invokeBestEffortBackendCancel(requestId, record.cancelBackend);
  }
  record.requestIds.clear();

  if (options.removeTask) {
    removeBackgroundTask(record.taskId);
  }
}

function findActiveRecord(taskIdOrDocumentKey: string): ActiveDocumentTranslationRecord | undefined {
  const direct = activeDocumentTranslations.get(taskIdOrDocumentKey);

  if (direct) {
    return direct;
  }

  for (const record of activeDocumentTranslations.values()) {
    if (record.documentKey === taskIdOrDocumentKey) {
      return record;
    }
  }

  return undefined;
}

const handleWindowBeforeUnload = () => {
  abortAllActiveDocumentTranslations();
};

/**
 * 保证全窗口生命周期内仅注册一个 beforeunload 监听器，避免关窗/刷新泄漏付费翻译。
 */
export function ensureBeforeUnloadAbortBinding(target?: UnloadEventTarget | null): void {
  if (target === undefined && boundUnloadTarget !== null) {
    return;
  }

  const resolvedTarget =
    target !== undefined
      ? target
      : (typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null);

  if (!resolvedTarget || boundUnloadTarget === resolvedTarget) {
    return;
  }

  if (boundUnloadTarget) {
    boundUnloadTarget.removeEventListener('beforeunload', handleWindowBeforeUnload);
  }

  resolvedTarget.addEventListener('beforeunload', handleWindowBeforeUnload);
  boundUnloadTarget = resolvedTarget;
}

/**
 * 在模块级注册表登记运行中的全文翻译任务，使阅读标签页关闭后仍可由 TaskCenter 控制取消。
 */
export function registerActiveDocumentTranslation(
  options: RegisterActiveDocumentTranslationOptions,
): ActiveDocumentTranslationRecord {
  ensureBeforeUnloadAbortBinding();

  const existing = activeDocumentTranslations.get(options.taskId);

  if (existing && existing.controller !== options.controller) {
    activeDocumentTranslations.delete(options.taskId);
    abortRecord(existing, { invokeOnCancel: false, removeTask: false });
  }

  const record: ActiveDocumentTranslationRecord = {
    taskId: options.taskId,
    documentKey: options.documentKey,
    controller: options.controller,
    requestIds: new Set(options.requestIds ?? []),
    onCancel: options.onCancel,
    cancelBackend: options.cancelBackend,
  };
  activeDocumentTranslations.set(options.taskId, record);
  return record;
}

/**
 * 关联在途的后端翻译 requestId；若任务已被取消则立即尽力通知后端中止。
 */
export function trackDocumentTranslationRequestId(
  taskId: string,
  requestId: string,
): () => void {
  const normalized = requestId.trim();

  if (!normalized) {
    return () => {};
  }

  const record = activeDocumentTranslations.get(taskId);

  if (!record || record.controller.signal.aborted) {
    invokeBestEffortBackendCancel(normalized, record?.cancelBackend);
    return () => {};
  }

  record.requestIds.add(normalized);
  return () => {
    record.requestIds.delete(normalized);
  };
}

export function unregisterActiveDocumentTranslation(
  taskId: string,
  controller?: AbortController,
): void {
  const existing = activeDocumentTranslations.get(taskId);

  if (!existing) {
    return;
  }

  if (controller && existing.controller !== controller) {
    return;
  }

  activeDocumentTranslations.delete(taskId);
}

/**
 * 通过任务 ID 或 documentKey 取消全文翻译：中止 AbortController、通知后端并移出 TaskCenter。
 */
export function cancelActiveDocumentTranslation(taskIdOrDocumentKey: string): boolean {
  const record = findActiveRecord(taskIdOrDocumentKey);

  if (!record) {
    if (taskIdOrDocumentKey.startsWith('translate:')) {
      removeBackgroundTask(taskIdOrDocumentKey);
    }
    return false;
  }

  activeDocumentTranslations.delete(record.taskId);
  abortRecord(record, { invokeOnCancel: true, removeTask: true });
  return true;
}

/**
 * 窗口卸载/刷新时一次性中止所有在途全文翻译任务。
 */
export function abortAllActiveDocumentTranslations(): number {
  const snapshot = Array.from(activeDocumentTranslations.values());
  activeDocumentTranslations.clear();

  for (const record of snapshot) {
    abortRecord(record, { invokeOnCancel: false, removeTask: true });
  }

  return snapshot.length;
}

export function hasActiveDocumentTranslation(taskIdOrDocumentKey: string): boolean {
  return Boolean(findActiveRecord(taskIdOrDocumentKey));
}

export function getActiveDocumentTranslation(
  taskIdOrDocumentKey: string,
): ActiveDocumentTranslationRecord | undefined {
  return findActiveRecord(taskIdOrDocumentKey);
}

export function listActiveDocumentTranslationTaskIds(): string[] {
  return Array.from(activeDocumentTranslations.keys());
}

export function resetDocumentTranslationManagerForTests(): void {
  if (boundUnloadTarget) {
    boundUnloadTarget.removeEventListener('beforeunload', handleWindowBeforeUnload);
    boundUnloadTarget = null;
  }

  activeDocumentTranslations.clear();
}

ensureBeforeUnloadAbortBinding();
