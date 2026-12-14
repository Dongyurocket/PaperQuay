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
    throw new Error(rawMessage);
  } finally {
    if (request.signal && onAbort) {
      request.signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function getAvailableReparseModelPresets(): Promise<QaModelPreset[]> {
  return await loadAvailableModelPresets();
}
