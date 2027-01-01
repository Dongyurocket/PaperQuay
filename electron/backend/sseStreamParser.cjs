const { createParser } = require('eventsource-parser');

const DEFAULT_STREAM_TIMEOUT_MS = 90_000;

/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} error */
function toError(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? 'Unknown error');
}

/** @param {unknown} apiMode */
function normalizeApiMode(apiMode) {
  return apiMode === 'responses' ? 'responses' : 'chat_completions';
}

/**
 * @param {{ headers: { get(name: string): string | null } }} response
 * @param {string} text
 */
function isLikelySseResponse(response, text) {
  const contentType = cleanString(response.headers.get('content-type')).toLowerCase();
  return contentType.includes('text/event-stream') || /^\s*(event:|data:)/i.test(text);
}

/** @param {Array<Record<string, any>>} chunks */
function mergeChatCompletionChunks(chunks) {
  /** @type {Record<string, any> | null} */
  let base = null;
  /** @type {Map<number, string>} */
  const roleByChoice = new Map();
  /** @type {Map<number, string>} */
  const contentByChoice = new Map();
  /** @type {Map<number, string>} */
  const reasoningByChoice = new Map();
  /** @type {Map<number, Array<Record<string, any>>>} */
  const toolCallsByChoice = new Map();
  /** @type {Map<number, number>} */
  const lastToolIndexByChoice = new Map();

  for (const chunk of chunks) {
    if (!base) {
      base = {
        id: chunk.id,
        object: chunk.object || 'chat.completion',
        created: chunk.created,
        model: chunk.model,
        choices: [],
      };
    }

    for (const choice of Array.isArray(chunk.choices) ? chunk.choices : []) {
      const index = Number.isFinite(choice.index) ? choice.index : 0;
      const delta = choice.delta ?? {};
      const previous = contentByChoice.get(index) ?? '';
      const nextContent = previous + (typeof delta.content === 'string' ? delta.content : '');
      contentByChoice.set(index, nextContent);

      const reasoningDelta = [
        delta.reasoning_content,
        delta.reasoningContent,
        delta.thinking,
      ].filter((item) => typeof item === 'string').join('');

      if (reasoningDelta) {
        reasoningByChoice.set(index, (reasoningByChoice.get(index) ?? '') + reasoningDelta);
      }

      if (delta.role) {
        roleByChoice.set(index, delta.role);
      }

      if (Array.isArray(delta.tool_calls)) {
        const toolCalls = toolCallsByChoice.get(index) ?? [];

        for (const toolCallDelta of delta.tool_calls) {
          const incomingId = cleanString(toolCallDelta.id);
          /** @type {number} */
          let toolIndex;
          if (Number.isFinite(toolCallDelta.index)) {
            toolIndex = toolCallDelta.index;
          } else if (incomingId) {
            const matchedIndex = toolCalls.findIndex((item) => item?.id === incomingId);
            toolIndex = matchedIndex >= 0 ? matchedIndex : toolCalls.length;
          } else if (lastToolIndexByChoice.has(index)) {
            toolIndex = /** @type {number} */ (lastToolIndexByChoice.get(index));
          } else {
            toolIndex = toolCalls.length;
          }
          lastToolIndexByChoice.set(index, toolIndex);
          const currentToolCall = toolCalls[toolIndex] ?? {
            id: '',
            type: 'function',
            function: { name: '', arguments: '' },
          };
          const currentFunction = currentToolCall.function ?? { name: '', arguments: '' };
          const nextFunction = {
            ...currentFunction,
            name: (() => {
              const currentName = currentFunction.name || '';
              const incomingName = typeof toolCallDelta.function?.name === 'string' ? toolCallDelta.function.name : '';
              return !incomingName || incomingName === currentName ? currentName : currentName + incomingName;
            })(),
            arguments: `${currentFunction.arguments ?? ''}${typeof toolCallDelta.function?.arguments === 'string' ? toolCallDelta.function.arguments : ''}`,
          };

          toolCalls[toolIndex] = {
            ...currentToolCall,
            id: currentToolCall.id || incomingId,
            type: currentToolCall.type || cleanString(toolCallDelta.type) || 'function',
            function: nextFunction,
            ...(toolCallDelta.extra_content !== undefined ? { extra_content: toolCallDelta.extra_content } : {}),
          };
        }

        toolCallsByChoice.set(index, toolCalls);
      }

      base.choices[index] = {
        index,
        message: {
          role: roleByChoice.get(index) ?? 'assistant',
          content: nextContent,
          reasoning_content: reasoningByChoice.get(index) || undefined,
          tool_calls: toolCallsByChoice.get(index)?.filter((toolCall) => toolCall?.function?.name) || undefined,
        },
        finish_reason: choice.finish_reason ?? base.choices[index]?.finish_reason ?? null,
      };
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      base.usage = chunk.usage;
    }
  }

  return base;
}

/** @param {unknown} eventType */
function responsesTerminalStatus(eventType) {
  switch (cleanString(eventType).toLowerCase()) {
    case 'response.completed':
    case 'response.done':
      return 'completed';
    case 'response.incomplete':
      return 'incomplete';
    case 'response.failed':
      return 'failed';
    case 'response.cancelled':
      return 'cancelled';
    default:
      return '';
  }
}

/**
 * @param {Record<string, any> | null | undefined} data
 * @param {string} status
 */
function responsesFailureMessage(data, status) {
  const error = data?.error;
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  if (error && typeof error === 'object') {
    const message = cleanString(error.message);
    if (message) return message;
  }
  return `Responses request ${status}`;
}

/**
 * Map an OpenAI Responses payload status onto chat-completions finish_reason.
 * failed/cancelled throw so callers surface a diagnosable error instead of an empty answer.
 * @param {Record<string, any> | null | undefined} data
 */
function normalizeResponsesFinishStatus(data) {
  const status = cleanString(data?.status).toLowerCase();
  if (!status) return 'stop';
  if (status === 'completed') return 'stop';
  if (status === 'incomplete') {
    const reason = cleanString(data?.incomplete_details?.reason);
    if (reason === 'max_output_tokens' || reason === 'max_tool_calls') return 'length';
    return reason ? `incomplete:${reason}` : 'incomplete';
  }
  if (status === 'failed' || status === 'cancelled') {
    /** @type {Error & { status?: string }} */
    const error = new Error(responsesFailureMessage(data, status));
    error.status = status;
    throw error;
  }
  return status;
}

/** @param {Array<Record<string, any>>} chunks */
function mergeResponsesChunks(chunks) {
  /** @type {Map<string, { deltaParts: string[]; doneText: string }>} */
  const textSegments = new Map();
  let fallbackOutputText = '';
  /** @type {string[]} */
  const reasoningSummaryParts = [];
  /** @type {Map<string, Record<string, any>>} */
  const reasoningItems = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const functionCallsById = new Map();
  /** @type {Map<number, Record<string, any>>} */
  const functionCallsByIndex = new Map();
  /** @type {Record<string, any> | null} */
  let base = null;

  /** @param {Record<string, any>} chunk */
  const getTextSegment = (chunk) => {
    const itemId = cleanString(chunk.item_id) || cleanString(chunk.id);
    const outIdx = Number.isFinite(chunk.output_index) ? String(chunk.output_index) : '0';
    const contentIdx = Number.isFinite(chunk.content_index) ? String(chunk.content_index) : '0';
    const key = itemId ? `${itemId}:${contentIdx}` : `idx:${outIdx}:${contentIdx}`;
    let segment = textSegments.get(key);
    if (!segment) {
      segment = { deltaParts: [], doneText: '' };
      textSegments.set(key, segment);
    }
    return segment;
  };

  for (const chunk of chunks) {
    if (!base) {
      base = {
        id: chunk.response?.id ?? chunk.id,
        object: 'response',
        output: [],
      };
    }

    if (chunk.response?.id) {
      base.id = chunk.response.id;
    }

    if (chunk.response?.usage || chunk.usage) {
      base.usage = chunk.response?.usage ?? chunk.usage;
    }

    const eventType = cleanString(chunk.type).toLowerCase();

    if (
      eventType === 'response.output_text.delta' ||
      eventType === 'response.text.delta' ||
      (!eventType && typeof chunk.delta === 'string')
    ) {
      getTextSegment(chunk).deltaParts.push(chunk.delta);
    } else if (
      eventType === 'response.output_text.done' ||
      eventType === 'response.text.done'
    ) {
      if (typeof chunk.text === 'string') {
        getTextSegment(chunk).doneText = chunk.text;
      }
    } else if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_summary.delta'
    ) {
      if (typeof chunk.delta === 'string') {
        reasoningSummaryParts.push(chunk.delta);
      }
    } else if (typeof chunk.output_text === 'string' && !eventType.endsWith('.added')) {
      fallbackOutputText = chunk.output_text;
    } else if (
      typeof chunk.text === 'string' &&
      !eventType.includes('reason') &&
      !eventType.endsWith('.done') &&
      !eventType.endsWith('.added')
    ) {
      getTextSegment(chunk).doneText = chunk.text;
    }

    const outputIndex = Number.isFinite(chunk.output_index) ? chunk.output_index : null;
    const item = chunk.item || chunk.output_item;

    if (item?.type === 'reasoning' && (eventType === 'response.output_item.added' || eventType === 'response.output_item.done')) {
      const key = outputIndex !== null ? `index:${outputIndex}` : (item.id ? `id:${item.id}` : `item:${reasoningItems.size}`);
      reasoningItems.set(key, { ...reasoningItems.get(key), ...item });
    }

    if (item?.type === 'function_call') {
      const explicitCallId = cleanString(item.call_id);
      const itemId = cleanString(item.id);
      const fallbackCallId = explicitCallId || itemId;
      const name = cleanString(item.name);
      const args = typeof item.arguments === 'string' ? item.arguments : '';
      const existing = (explicitCallId ? functionCallsById.get(explicitCallId) : null) ||
        (itemId ? functionCallsById.get(itemId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null) || {
          id: itemId || fallbackCallId,
          call_id: fallbackCallId,
          type: 'function_call',
          name,
          arguments: '',
        };
      const previousId = existing.id || '';
      const previousCallId = existing.call_id || '';
      const previousName = existing.name || '';
      const previousArgs = existing.arguments || '';

      const updated = Object.assign(existing, {
        ...item,
        id: itemId || previousId || fallbackCallId,
        call_id: explicitCallId || previousCallId || fallbackCallId,
        name: name || previousName,
        arguments: args || previousArgs,
      });

      if (updated.call_id) functionCallsById.set(updated.call_id, updated);
      if (updated.id) functionCallsById.set(updated.id, updated);
      if (outputIndex !== null) functionCallsByIndex.set(outputIndex, updated);
    }

    if (
      eventType === 'response.function_call_arguments.delta' ||
      eventType === 'response.function_call.arguments.delta'
    ) {
      const explicitCallId = cleanString(chunk.call_id);
      const itemId = cleanString(chunk.item_id);
      const fallbackCallId = explicitCallId || itemId;
      const existing = (explicitCallId ? functionCallsById.get(explicitCallId) : null) ||
        (itemId ? functionCallsById.get(itemId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null) || {
          id: itemId || fallbackCallId,
          call_id: fallbackCallId,
          type: 'function_call',
          name: '',
          arguments: '',
        };

      if (explicitCallId) existing.call_id = explicitCallId;
      if (itemId && !existing.id) existing.id = itemId;
      const delta = typeof chunk.delta === 'string' ? chunk.delta : '';
      existing.arguments = (existing.arguments || '') + delta;

      if (existing.call_id) functionCallsById.set(existing.call_id, existing);
      if (existing.id) functionCallsById.set(existing.id, existing);
      if (outputIndex !== null) functionCallsByIndex.set(outputIndex, existing);
    }

    if (
      eventType === 'response.function_call_arguments.done' ||
      eventType === 'response.function_call.arguments.done'
    ) {
      const explicitCallId = cleanString(chunk.call_id);
      const itemId = cleanString(chunk.item_id);
      const existing = (explicitCallId ? functionCallsById.get(explicitCallId) : null) ||
        (itemId ? functionCallsById.get(itemId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null);

      if (existing) {
        if (explicitCallId) {
          existing.call_id = explicitCallId;
          functionCallsById.set(explicitCallId, existing);
        }
        if (typeof chunk.arguments === 'string') {
          existing.arguments = chunk.arguments;
        }
      }
    }

    const terminalStatus = responsesTerminalStatus(eventType);
    if (terminalStatus) {
      const response = chunk.response && typeof chunk.response === 'object' ? chunk.response : null;
      if (response || terminalStatus === 'failed' || terminalStatus === 'cancelled') {
        base = {
          ...(response || base || { object: 'response', output: [] }),
          id: response?.id || base?.id,
          usage: response?.usage || chunk.usage || base?.usage,
          status: cleanString(response?.status) || terminalStatus,
          incomplete_details: response?.incomplete_details || chunk.incomplete_details || base?.incomplete_details,
          error: response?.error || chunk.error || base?.error,
          output: Array.isArray(response?.output)
            ? response.output
            : (Array.isArray(base?.output) ? base.output : []),
        };
      }
    }
  }

  const outputTextFromSegments = Array.from(textSegments.values())
    .map((segment) => (segment.deltaParts.length > 0 ? segment.deltaParts.join('') : segment.doneText))
    .join('');
  const outputText = outputTextFromSegments || fallbackOutputText;
  const reasoningSummaryText = reasoningSummaryParts.join('');

  const collectedToolCalls = Array.from(
    new Set([...functionCallsById.values(), ...functionCallsByIndex.values()]),
  ).filter((call) => call && call.name);

  let output = Array.isArray(base?.output) ? [...base.output] : [];

  if (output.length === 0) {
    if (reasoningItems.size > 0) {
      output.push(...reasoningItems.values());
    } else if (reasoningSummaryText) {
      output.push({
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: reasoningSummaryText }],
      });
    }

    if (outputText) {
      output.push({ type: 'message', content: [{ type: 'output_text', text: outputText }] });
    }

    for (const toolCall of collectedToolCalls) {
      output.push(toolCall);
    }
  } else {
    const hasFunctionCall = output.some((item) =>
      item?.type === 'function_call' ||
      (Array.isArray(item?.content) && item.content.some((/** @type {any} */ c) => c?.type === 'function_call')),
    );

    if (!hasFunctionCall && collectedToolCalls.length > 0) {
      output.push(...collectedToolCalls);
    }
  }

  return {
    ...base,
    output_text: cleanString(base?.output_text) || outputText,
    output,
  };
}

/**
 * Identifies harmless non-JSON SSE keepalive/heartbeat frames sent by gateways/proxies
 * (e.g. `[KEEPALIVE]`, `ping`, `keepalive`, or non-JSON comment/whitespace heartbeat lines).
 * Never suppresses frames tagged with `event: error`.
 * @param {string} data
 * @param {string} [eventName]
 */
function isIgnorableSseKeepaliveFrame(data, eventName = '') {
  const normalizedEvent = cleanString(eventName).toLowerCase();
  if (normalizedEvent === 'error') {
    return false;
  }
  const trimmed = cleanString(data);
  if (!trimmed || trimmed === '[DONE]') {
    return true;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === '[keepalive]'
    || lower === 'keepalive'
    || lower === 'keep-alive'
    || lower === 'ping'
    || lower === 'heartbeat'
  ) {
    return true;
  }
  if (
    normalizedEvent === 'ping'
    || normalizedEvent === 'keepalive'
    || normalizedEvent === 'keep-alive'
    || normalizedEvent === 'heartbeat'
  ) {
    return !trimmed.startsWith('{') && !trimmed.startsWith('[');
  }
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    if (trimmed.startsWith(':') || /^[\s.:-]+$/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {string} text
 * @param {string} label
 */
function parseSseJsonResponse(text, label) {
  /** @type {Array<Record<string, any>>} */
  const chunks = [];
  const parser = createParser({
    onEvent(event) {
      const data = cleanString(event.data);

      if (isIgnorableSseKeepaliveFrame(data, event.event)) {
        return;
      }

      chunks.push(JSON.parse(data));
    },
  });

  try {
    parser.feed(text);
    parser.feed('\n\n');
    parser.reset({ consume: true });
  } catch (error) {
    throw new Error(`${label} returned invalid SSE JSON: ${toError(error)}`);
  }

  if (chunks.length === 0) {
    throw new Error(`${label} returned empty SSE response`);
  }

  const last = chunks[chunks.length - 1];

  if (chunks.some((chunk) => Array.isArray(chunk?.choices))) {
    return mergeChatCompletionChunks(chunks);
  }

  if (chunks.some((chunk) => typeof chunk?.type === 'string' && chunk.type.startsWith('response.'))) {
    return mergeResponsesChunks(chunks);
  }

  return last;
}

/**
 * @param {Record<string, any> | null | undefined} data
 * @param {unknown} apiMode
 */
function pickStreamTextDelta(data, apiMode) {
  /** @param {unknown} value */
  const rawText = (value) => (typeof value === 'string' ? value : '');

  if (normalizeApiMode(apiMode) === 'responses') {
    const eventType = cleanString(data?.type).toLowerCase();

    if (eventType.includes('reason')) {
      return '';
    }

    if (data?.type === 'response.output_text.delta' || data?.type === 'response.text.delta') {
      return rawText(data?.delta);
    }

    if (eventType && eventType !== 'response.output_text.done') {
      return '';
    }

    return rawText(data?.delta?.text);
  }

  return rawText(data?.choices?.[0]?.delta?.content);
}

/**
 * @param {Record<string, any> | null | undefined} data
 * @param {unknown} apiMode
 */
function pickStreamThinkingDelta(data, apiMode) {
  /** @param {unknown} value */
  const rawText = (value) => (typeof value === 'string' ? value : '');

  if (normalizeApiMode(apiMode) === 'responses') {
    const eventType = cleanString(data?.type).toLowerCase();

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_summary.delta'
    ) {
      return rawText(data?.delta);
    }

    return '';
  }

  const delta = data?.choices?.[0]?.delta ?? {};

  return [
    delta.reasoning_content,
    delta.reasoningContent,
    delta.thinking,
  ].filter((item) => typeof item === 'string').join('');
}

/**
 * @param {Array<Record<string, any>>} chunks
 * @param {unknown} apiMode
 */
function mergeOpenAiStreamChunks(chunks, apiMode) {
  if (chunks.some((chunk) => Array.isArray(chunk?.choices))) {
    return mergeChatCompletionChunks(chunks);
  }

  if (chunks.some((chunk) => typeof chunk?.type === 'string' && chunk.type.startsWith('response.'))) {
    return mergeResponsesChunks(chunks);
  }

  return normalizeApiMode(apiMode) === 'responses'
    ? mergeResponsesChunks(chunks)
    : mergeChatCompletionChunks(chunks);
}

/**
 * @param {Response} response
 * @param {Record<string, any>} [options]
 * @param {Record<string, any>} [handlers]
 */
async function readOpenAiStreamResponse(response, options = {}, handlers = {}) {
  if (!response?.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`OpenAI-compatible stream HTTP ${response?.status ?? 'unknown'}: ${text}`);
  }

  if (!response.body) {
    throw new Error('OpenAI-compatible stream returned no readable body');
  }

  let effectiveApiMode = normalizeApiMode(options?.apiMode);
  const idleTimeoutMs = Number.isFinite(options?.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? Math.trunc(options.idleTimeoutMs)
    : DEFAULT_STREAM_TIMEOUT_MS;
  /** @type {AbortSignal | undefined} */
  const externalSignal = options?.signal;
  const allowEmpty = options?.allowEmpty === true;
  /** @type {Array<Record<string, any>>} */
  const chunks = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  /** @type {(Error & { isUpstreamStreamError?: boolean }) | null} */
  let upstreamError = null;

  /** @param {string} message */
  const markUpstreamError = (message) => {
    /** @type {Error & { isUpstreamStreamError?: boolean }} */
    const err = new Error(message || 'OpenAI-compatible stream failed');
    err.isUpstreamStreamError = true;
    upstreamError = err;
    throw err;
  };

  const parser = createParser({
    onEvent(event) {
      const data = cleanString(event.data);

      if (cleanString(event.event).toLowerCase() === 'error') {
        let message = data;
        try {
          const parsed = JSON.parse(data);
          message = parsed?.error?.message || parsed?.message || data;
        } catch {}
        markUpstreamError(message || 'OpenAI-compatible stream failed');
      }

      if (isIgnorableSseKeepaliveFrame(data, event.event)) {
        return;
      }

      const chunk = JSON.parse(data);

      if (chunk?.type === 'error' || chunk?.error) {
        const message = typeof chunk.error === 'string'
          ? chunk.error
          : chunk?.error?.message || chunk?.message || 'OpenAI-compatible stream failed';
        markUpstreamError(message);
      }

      const eventType = cleanString(chunk?.type).toLowerCase();
      if (eventType === 'response.failed' || eventType === 'response.cancelled') {
        const status = eventType === 'response.cancelled' ? 'cancelled' : 'failed';
        markUpstreamError(responsesFailureMessage(chunk.response || chunk, status));
      }

      if (effectiveApiMode === 'responses' && Array.isArray(chunk?.choices)) {
        effectiveApiMode = 'chat_completions';
      }

      chunks.push(chunk);
      handlers.onEvent?.(chunk);
      for (const choice of Array.isArray(chunk?.choices) ? chunk.choices : []) {
        for (const delta of Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : []) {
          handlers.onToolCallDelta?.(delta, chunk);
        }
      }
      if ((eventType === 'response.output_item.added' || eventType === 'response.output_item.done') && (chunk.item || chunk.output_item)?.type === 'function_call') {
        handlers.onToolCallDelta?.(chunk.item || chunk.output_item, chunk);
      } else if (eventType === 'response.function_call_arguments.delta' || eventType === 'response.function_call.arguments.delta') {
        handlers.onToolCallDelta?.(chunk, chunk);
      }

      const textDelta = pickStreamTextDelta(chunk, effectiveApiMode);
      if (textDelta) {
        handlers.onTextDelta?.(textDelta, chunk);
      }

      const thinkingDelta = pickStreamThinkingDelta(chunk, effectiveApiMode);
      if (thinkingDelta) {
        handlers.onThinkingDelta?.(thinkingDelta, chunk);
      }
    },
  });

  const readChunkWithIdleTimeout = async () => {
    if (externalSignal?.aborted) {
      const aborted = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
      aborted.name = 'AbortError';
      throw aborted;
    }
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    /** @type {(() => void) | null} */
    let onAbort = null;
    /** @type {Array<Promise<never>>} */
    const guards = [];
    if (idleTimeoutMs > 0) {
      guards.push(new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          const timeoutErr = new Error(`AGENT_MODEL_TIMEOUT: Stream idle timeout after ${idleTimeoutMs}ms.`);
          timeoutErr.name = 'TimeoutError';
          reject(timeoutErr);
        }, idleTimeoutMs);
      }));
    }
    if (externalSignal) {
      guards.push(new Promise((_resolve, reject) => {
        onAbort = () => {
          const aborted = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
          aborted.name = 'AbortError';
          reject(aborted);
        };
        externalSignal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    try {
      return guards.length > 0
        ? await Promise.race([reader.read(), ...guards])
        : await reader.read();
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) externalSignal?.removeEventListener('abort', onAbort);
    }
  };

  try {
    while (true) {
      const { done, value } = await readChunkWithIdleTimeout();

      if (done) {
        break;
      }

      parser.feed(decoder.decode(value, { stream: true }));
    }

    const tail = decoder.decode();
    if (tail) {
      parser.feed(tail);
    }

    parser.feed('\n\n');
    parser.reset({ consume: true });
  } catch (error) {
    await reader.cancel().catch(() => {});
    const err = /** @type {any} */ (error);
    if (
      upstreamError ||
      err?.isUpstreamStreamError ||
      err?.name === 'AbortError' ||
      err?.name === 'TimeoutError'
    ) {
      throw upstreamError || error;
    }
    throw new Error(`OpenAI-compatible stream returned invalid SSE JSON: ${toError(error)}`);
  }

  if (chunks.length === 0) {
    if (allowEmpty) {
      return mergeOpenAiStreamChunks(chunks, effectiveApiMode);
    }
    throw new Error('OpenAI-compatible stream returned empty SSE response');
  }

  return mergeOpenAiStreamChunks(chunks, effectiveApiMode);
}

module.exports = {
  DEFAULT_STREAM_TIMEOUT_MS,
  isLikelySseResponse,
  mergeChatCompletionChunks,
  mergeOpenAiStreamChunks,
  mergeResponsesChunks,
  normalizeApiMode,
  normalizeResponsesFinishStatus,
  parseSseJsonResponse,
  pickStreamTextDelta,
  pickStreamThinkingDelta,
  readOpenAiStreamResponse,
  responsesFailureMessage,
  responsesTerminalStatus,
};
