import { invoke } from '../platform/electron/core';
import {
  loadAvailableModelPresets,
  loadModelPresetById,
} from './modelPresets';
import type { QaModelPreset } from '../types/reader';
import { sanitizeClientReparsedText } from '../utils/markdown';

export { sanitizeClientReparsedText };

export interface ReparseBlockRequest {
  text: string;
  blockType?: string;
  /** Original PDF bbox crop, prepared and shown before a model request. */
  imageDataUrl?: string;
  customPrompt?: string;
  preferredPresetId?: string | null;
  /** Optional abort signal for cancelling in-flight main-process vision requests. */
  signal?: AbortSignal;
  /** Optional explicit reasoning effort override; omitted when unset or 'auto'. */
  reasoningEffort?: 'auto' | 'minimal' | 'low';
  /** Optional transport retry override (e.g. 0 when batch runner handles 429 cooldown). */
  maxRetries?: number;
}

export interface ReparseBlockResult {
  reparsedText: string;
  modelName: string;
}

export interface StructuredReparseErrorMeta {
  httpStatus?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  code?: string;
}

export class BlockReparseError extends Error {
  httpStatus?: number;
  retryable?: boolean;
  retryAfterMs?: number;
  code?: string;

  constructor(message: string, meta: StructuredReparseErrorMeta = {}) {
    super(message);
    this.name = 'BlockReparseError';
    if (meta.httpStatus !== undefined) {
      this.httpStatus = meta.httpStatus;
    }
    if (meta.retryable !== undefined) {
      this.retryable = meta.retryable;
    }
    if (meta.retryAfterMs !== undefined) {
      this.retryAfterMs = meta.retryAfterMs;
    }
    if (meta.code !== undefined) {
      this.code = meta.code;
    }
  }
}

const PQ_HTTP_META_PATTERN = /\s*\[PQ_HTTP_META:(\{[^}\n]*\})\]\s*$/;

export function parseStructuredReparseError(
  error: unknown,
  fallback = 'AI 重新识别区块失败',
): BlockReparseError {
  const rawMessage = toErrorMessage(error, fallback);
  let cleanMessage = rawMessage;
  let httpStatus: number | undefined;
  let retryable: boolean | undefined;
  let retryAfterMs: number | undefined;
  let code: string | undefined;

  if (error && typeof error === 'object') {
    const record = error as {
      httpStatus?: unknown;
      status?: unknown;
      retryable?: unknown;
      retryAfterMs?: unknown;
      code?: unknown;
    };
    const directStatus = typeof record.httpStatus === 'number'
      ? record.httpStatus
      : typeof record.status === 'number'
        ? record.status
        : undefined;
    if (directStatus !== undefined && Number.isInteger(directStatus) && directStatus > 0) {
      httpStatus = directStatus;
    }
    if (typeof record.retryable === 'boolean') {
      retryable = record.retryable;
    }
    if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs > 0) {
      retryAfterMs = Math.trunc(record.retryAfterMs);
    }
    if (typeof record.code === 'string' && record.code) {
      code = record.code;
    }
  }

  const metaMatch = rawMessage.match(PQ_HTTP_META_PATTERN);
  if (metaMatch) {
    cleanMessage = rawMessage.replace(PQ_HTTP_META_PATTERN, '').trim() || fallback;
    try {
      const parsed = JSON.parse(metaMatch[1]) as Record<string, unknown>;
      if (httpStatus === undefined && typeof parsed.httpStatus === 'number' && Number.isInteger(parsed.httpStatus) && parsed.httpStatus > 0) {
        httpStatus = parsed.httpStatus;
      }
      if (retryable === undefined && typeof parsed.retryable === 'boolean') {
        retryable = parsed.retryable;
      }
      if (retryAfterMs === undefined && typeof parsed.retryAfterMs === 'number' && Number.isFinite(parsed.retryAfterMs) && parsed.retryAfterMs > 0) {
        retryAfterMs = Math.trunc(parsed.retryAfterMs);
      }
    } catch {
      // Ignore malformed metadata marker and keep cleaned message.
    }
  }

  const result = new BlockReparseError(cleanMessage, {
    httpStatus,
    retryable,
    retryAfterMs,
    code,
  });

  const isTimeout =
    (error instanceof Error && error.name === 'TimeoutError') ||
    /AGENT_MODEL_TIMEOUT/.test(cleanMessage);
  if (isTimeout) {
    result.name = 'TimeoutError';
    if (result.retryable === undefined) {
      result.retryable = true;
    }
  }

  return result;
}

function createReparseCancelledError(): Error {
  const error = new Error('BLOCK_REPARSE_CANCELLED: Block reparse request was cancelled.') as Error & {
    code?: string;
  };
  error.name = 'AbortError';
  error.code = 'BLOCK_REPARSE_CANCELLED';
  return error;
}

function generateReparseRequestId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `reparse-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return fallback;
}

export async function reparseBlockWithAi(
  request: ReparseBlockRequest,
): Promise<ReparseBlockResult> {
  if (request.signal?.aborted) {
    throw createReparseCancelledError();
  }

  const modelPreset = await loadModelPresetById(request.preferredPresetId);

  if (request.signal?.aborted) {
    throw createReparseCancelledError();
  }

  if (!modelPreset?.apiKey?.trim() || !modelPreset.baseUrl?.trim() || !modelPreset.model?.trim()) {
    throw new Error('请先在设置中配置可用的 AI 模型（需要有效的 Base URL、API Key 与模型名称）。');
  }

  if (request.imageDataUrl && modelPreset.supportsVision !== true) {
    throw new Error('所选模型未启用视觉能力。请重新选择模型；本次未发送请求。');
  }

  const requestId = request.signal ? generateReparseRequestId() : undefined;
  const onAbort = requestId
    ? () => {
        void invoke<boolean>('reparse_block_cancel', { requestId }).catch(() => undefined);
      }
    : undefined;
  if (request.signal && onAbort) {
    request.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const rawResult = await invoke<string>('reparse_block_openai_compatible', {
      ...(requestId ? { requestId } : {}),
      options: {
        ...modelPreset,
        text: request.text,
        blockType: request.blockType,
        imageDataUrl: request.imageDataUrl,
        customPrompt: request.customPrompt,
        ...(request.reasoningEffort && request.reasoningEffort !== 'auto'
          ? { reasoningEffort: request.reasoningEffort }
          : {}),
        ...(typeof request.maxRetries === 'number' && Number.isInteger(request.maxRetries) && request.maxRetries >= 0
          ? { maxRetries: request.maxRetries }
          : {}),
      },
    });

    if (request.signal?.aborted) {
      throw createReparseCancelledError();
    }

    const reparsedText = sanitizeClientReparsedText(rawResult || '');

    return {
      reparsedText,
      modelName: modelPreset.label || modelPreset.model,
    };
  } catch (error) {
    const rawMessage = toErrorMessage(error, 'AI 重新识别区块失败');
    if (request.signal?.aborted || /BLOCK_REPARSE_CANCELLED|AGENT_MODEL_ABORTED/.test(rawMessage)) {
      throw createReparseCancelledError();
    }
    throw parseStructuredReparseError(error, 'AI 重新识别区块失败');
  } finally {
    if (request.signal && onAbort) {
      request.signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function getAvailableReparseModelPresets(): Promise<QaModelPreset[]> {
  return await loadAvailableModelPresets();
}
