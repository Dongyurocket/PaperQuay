import { invoke } from '../platform/electron/core';
import { listen } from '../platform/electron/event';
import type {
  DocumentChatCitation,
  DocumentChatQaContext,
  OpenAICompatibleQaOptions,
  QaRetrievalStep,
  QaRetrievalTrace,
} from '../types/reader';
import { cleanQaAssistantOutput } from '../utils/qaOutput';

const QA_STREAM_EVENT = 'paperquay://qa-stream';

interface QaStreamEventPayload {
  requestId: string;
  kind:
    | 'delta'
    | 'thinking_delta'
    | 'round_start'
    | 'tool_step'
    | 'citations_snapshot'
    | 'draft_text_to_step'
    | 'done'
    | 'error';
  text?: string | null;
  error?: string | null;
  round?: number;
  maxRounds?: number;
  step?: QaRetrievalStep;
  citations?: DocumentChatCitation[];
  noteCitations?: DocumentChatCitation[];
  qaContextPatch?: Partial<DocumentChatQaContext>;
  finalCitations?: DocumentChatCitation[];
  retrievalTrace?: QaRetrievalTrace;
  usage?: QaRetrievalTrace['usage'];
  fallbackReason?: string;
  provenanceSummary?: QaRetrievalTrace['provenanceSummary'];
}

interface QaStreamHandlers {
  onDelta?: (text: string, fullText: string) => void;
  onThinkingDelta?: (text: string, fullThinking: string) => void;
  onRoundStart?: (round: number, maxRounds: number) => void;
  onToolStep?: (step: QaRetrievalStep) => void;
  onCitationsSnapshot?: (
    citations: DocumentChatCitation[],
    qaContextPatch?: Partial<DocumentChatQaContext>,
  ) => void;
  onDraftTextToStep?: (round: number, text: string) => void;
  onRetrievalDone?: (payload: {
    finalCitations?: DocumentChatCitation[];
    retrievalTrace?: QaRetrievalTrace;
    usage?: QaRetrievalTrace['usage'];
    fallbackReason?: string;
    provenanceSummary?: QaRetrievalTrace['provenanceSummary'];
  }) => void;
  onDone?: (fullText: string) => void;
  onError?: (message: string) => void;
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

export async function askDocumentOpenAICompatible(
  options: OpenAICompatibleQaOptions,
): Promise<string> {
  try {
    return cleanQaAssistantOutput(await invoke<string>('ask_document_openai_compatible', { options }));
  } catch (error) {
    throw new Error(toErrorMessage(error, '调用论文问答接口失败'));
  }
}

export async function askDocumentOpenAICompatibleStream(
  options: OpenAICompatibleQaOptions,
  handlers: QaStreamHandlers = {},
  signal?: AbortSignal,
): Promise<string> {
  const requestId = crypto.randomUUID();
  let answer = '';
  let thinking = '';
  let streamError = '';
  let retrievalDoneReceived = false;
  const unlisten = await listen<QaStreamEventPayload>(QA_STREAM_EVENT, (event) => {
    const payload = event.payload;

    if (!payload || payload.requestId !== requestId || signal?.aborted) {
      return;
    }

    if (payload.kind === 'delta') {
      const delta = payload.text ?? '';

      if (!delta) {
        return;
      }

      answer += delta;
      handlers.onDelta?.(delta, cleanQaAssistantOutput(answer));
      return;
    }

    if (payload.kind === 'thinking_delta') {
      const thinkingDelta = payload.text ?? '';

      if (!thinkingDelta) {
        return;
      }

      thinking += thinkingDelta;
      handlers.onThinkingDelta?.(thinkingDelta, thinking);
      return;
    }

    if (payload.kind === 'round_start') {
      handlers.onRoundStart?.(payload.round ?? 0, payload.maxRounds ?? 0);
      return;
    }

    if (payload.kind === 'tool_step' && payload.step) {
      handlers.onToolStep?.(payload.step);
      return;
    }

    if (payload.kind === 'citations_snapshot') {
      handlers.onCitationsSnapshot?.([...(payload.citations ?? []), ...(payload.noteCitations ?? [])], payload.qaContextPatch);
      return;
    }

    if (payload.kind === 'draft_text_to_step') {
      answer = '';
      handlers.onDraftTextToStep?.(payload.round ?? 0, payload.text ?? '');
      return;
    }

    if (payload.kind === 'error') {
      streamError = payload.error || '论文问答流式输出失败';
      handlers.onError?.(streamError);
      return;
    }

    if (payload.kind === 'done') {
      retrievalDoneReceived = true;
      handlers.onRetrievalDone?.({
        finalCitations: payload.finalCitations
          ? [...payload.finalCitations, ...(payload.noteCitations ?? [])] : undefined,
        retrievalTrace: payload.retrievalTrace,
        usage: payload.usage,
        fallbackReason: payload.fallbackReason,
        provenanceSummary: payload.provenanceSummary,
      });
      handlers.onDone?.(cleanQaAssistantOutput(answer));
    }
  });

  const abort = () => { void invoke('ask_document_openai_compatible_stream_cancel', { requestId }).catch(() => {}); };
  try {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    signal?.addEventListener('abort', abort, { once: true });
    const completedResult = await invoke<
      | string
      | void
      | {
          answer?: string;
          finalCitations?: DocumentChatCitation[];
          noteCitations?: DocumentChatCitation[];
          retrievalTrace?: QaRetrievalTrace;
          usage?: QaRetrievalTrace['usage'];
          fallbackReason?: string;
          provenanceSummary?: QaRetrievalTrace['provenanceSummary'];
        }
    >('ask_document_openai_compatible_stream', {
      requestId,
      options,
    });

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    if (streamError) {
      throw new Error(streamError);
    }

    if (completedResult && typeof completedResult === 'object') {
      if (!retrievalDoneReceived) {
        retrievalDoneReceived = true;
        handlers.onRetrievalDone?.({
          finalCitations: completedResult.finalCitations
            ? [...completedResult.finalCitations, ...(completedResult.noteCitations ?? [])] : undefined,
          retrievalTrace: completedResult.retrievalTrace,
          usage: completedResult.usage,
          fallbackReason: completedResult.fallbackReason,
          provenanceSummary: completedResult.provenanceSummary,
        });
      }
      return cleanQaAssistantOutput(completedResult.answer ?? answer);
    }
    return cleanQaAssistantOutput(typeof completedResult === 'string' ? completedResult : answer);
  } catch (error) {
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const message = toErrorMessage(error, streamError || '调用论文问答流式接口失败');
    handlers.onError?.(message);
    throw new Error(message);
  } finally {
    signal?.removeEventListener('abort', abort);
    unlisten();
  }
}
