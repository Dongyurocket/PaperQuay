const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createParser } = require('eventsource-parser');

const QA_STREAM_EVENT = 'paperquay://qa-stream';
const AGENT_STREAM_EVENT = 'paperquay://agent-stream';
const MINERU_API_BASE = 'https://mineru.net/api/v4';

function now() {
  return Date.now();
}

function id(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function toError(error) {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'string') return error;
  return String(error ?? 'Unknown error');
}

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function parseMineruTokens(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((item) => cleanString(item))
      .filter(Boolean)
      .filter((item, index, self) => self.indexOf(item) === index);
  }
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean)
    .filter((item, index, self) => self.indexOf(item) === index);
}

function safeFileName(name, fallback = 'paper.pdf') {
  const cleaned = cleanString(name) || fallback;
  return cleaned.replace(/[\\/:*?"<>|]+/g, '_');
}

function fileNameFromPath(filePath) {
  return path.basename(String(filePath || '')) || 'paper.pdf';
}

function isPdf(filePath) {
  return String(filePath || '').trim().toLowerCase().endsWith('.pdf');
}

function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJson(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, JSON.stringify(value, null, 2), 'utf8');
}

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSyncMilliseconds(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// Windows MoveFileEx fails with EPERM/EBUSY while another process briefly holds
// the destination open (antivirus, indexer, a concurrent reader). Retry a few
// times instead of falling back to a non-atomic overwrite. Concurrent writers
// on busy CI/Windows machines can hold the destination longer than 300ms, so
// allow up to ~1.5s before surfacing the error.
function renameSyncWithRetry(from, to, attempts = 60) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt + 1 >= attempts || !TRANSIENT_RENAME_CODES.has(error?.code)) throw error;
      sleepSyncMilliseconds(25);
    }
  }
}

/**
 * Atomic JSON write: write a sibling temp file, fsync it, then rename over the
 * target. Readers see either the previous file or the complete new one; a crash
 * or concurrent writer can no longer leave a truncated JSON document behind.
 */
function writeJsonSync(filePath, value) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const data = JSON.stringify(value, null, 2);
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  let descriptor;
  try {
    descriptor = fs.openSync(tempPath, 'wx', 0o600);
    fs.writeFileSync(descriptor, data, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    renameSyncWithRetry(tempPath, filePath);
  } catch (error) {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch {}
    }
    try { fs.rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

async function pathExists(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function ensureFile(filePath) {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${filePath}`);
  }
}

function hashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);

    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function normalizeBaseUrl(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/\/v\d+$/i.test(trimmed)) return trimmed;
  if (/\/(chat\/completions|embeddings|models|responses?)$/i.test(trimmed)) {
    return trimmed.replace(/\/(chat\/completions|embeddings|models|responses?)$/i, '');
  }
  return `${trimmed}/v1`;
}

function normalizeApiMode(apiMode) {
  return apiMode === 'responses' ? 'responses' : 'chat_completions';
}

function chatEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/chat/completions`;
}

function responsesEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/responses?$/i.test(trimmed)) {
    return trimmed.replace(/\/response$/i, '/responses');
  }
  return `${normalizeBaseUrl(trimmed)}/responses`;
}

function completionEndpoint(options) {
  return normalizeApiMode(options?.apiMode) === 'responses'
    ? responsesEndpoint(options?.baseUrl)
    : chatEndpoint(options?.baseUrl);
}

function safeEndpointOrigin(endpoint) {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'configured model endpoint';
  }
}

function modelRequestError(error, endpoint, signal) {
  if (signal?.aborted || error?.name === 'AbortError') {
    const aborted = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
    aborted.name = 'AbortError';
    return aborted;
  }

  const code = cleanString(error?.cause?.code || error?.code).toUpperCase();
  const timeout = error?.name === 'TimeoutError' || code === 'ETIMEDOUT';
  const kind = timeout ? 'AGENT_MODEL_TIMEOUT' : 'AGENT_MODEL_NETWORK_ERROR';
  const codeSuffix = code ? ` (${code})` : '';
  return new Error(`${kind}${codeSuffix}: Unable to reach ${safeEndpointOrigin(endpoint)}.`);
}

function embeddingsEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/embeddings$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/embeddings`;
}

function modelsEndpoint(baseUrl) {
  const trimmed = cleanString(baseUrl).replace(/\/+$/, '');
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/models`;
}

async function readRequestJson(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} HTTP ${response.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    if (isLikelySseResponse(response, text)) {
      return parseSseJsonResponse(text, label);
    }

    throw new Error(`${label} returned invalid JSON: ${toError(error)}`);
  }
}

function isLikelySseResponse(response, text) {
  const contentType = cleanString(response.headers.get('content-type')).toLowerCase();
  return contentType.includes('text/event-stream') || /^\s*(event:|data:)/i.test(text);
}

function mergeChatCompletionChunks(chunks) {
  let base = null;
  const roleByChoice = new Map();
  const contentByChoice = new Map();
  const reasoningByChoice = new Map();
  const toolCallsByChoice = new Map();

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
          const toolIndex = Number.isFinite(toolCallDelta.index) ? toolCallDelta.index : toolCalls.length;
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
            id: currentToolCall.id || cleanString(toolCallDelta.id),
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
    const error = new Error(responsesFailureMessage(data, status));
    error.status = status;
    throw error;
  }
  return status;
}

function mergeResponsesChunks(chunks) {
  const outputParts = [];
  const reasoningSummaryParts = [];
  const reasoningItems = new Map();
  const functionCallsById = new Map();
  const functionCallsByIndex = new Map();
  let base = null;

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
      outputParts.push(chunk.delta);
    } else if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_summary.delta'
    ) {
      reasoningSummaryParts.push(chunk.delta);
    } else if (typeof chunk.output_text === 'string') {
      outputParts.push(chunk.output_text);
    } else if (typeof chunk.text === 'string' && !eventType.includes('reason')) {
      outputParts.push(chunk.text);
    }

    const outputIndex = Number.isFinite(chunk.output_index) ? chunk.output_index : null;
    const item = chunk.item || chunk.output_item;

    if (item?.type === 'reasoning' && (eventType === 'response.output_item.added' || eventType === 'response.output_item.done')) {
      const key = outputIndex !== null ? `index:${outputIndex}` : (item.id ? `id:${item.id}` : `item:${reasoningItems.size}`);
      reasoningItems.set(key, { ...reasoningItems.get(key), ...item });
    }

    if (item?.type === 'function_call') {
      const callId = cleanString(item.call_id || item.id);
      const name = cleanString(item.name);
      const args = typeof item.arguments === 'string' ? item.arguments : '';
      const existing = (callId ? functionCallsById.get(callId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null) || {
          id: cleanString(item.id) || callId,
          call_id: callId,
          type: 'function_call',
          name,
          arguments: '',
        };

      const updated = Object.assign(existing, {
        ...item,
        id: existing.id || callId,
        call_id: existing.call_id || callId,
        name: existing.name || name,
        arguments: args || existing.arguments,
      });

      if (updated.call_id) functionCallsById.set(updated.call_id, updated);
      if (item.id) functionCallsById.set(item.id, updated);
      if (outputIndex !== null) functionCallsByIndex.set(outputIndex, updated);
    }

    if (
      eventType === 'response.function_call_arguments.delta' ||
      eventType === 'response.function_call.arguments.delta'
    ) {
      const callId = cleanString(chunk.call_id || chunk.item_id);
      const existing = (callId ? functionCallsById.get(callId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null) || {
          id: callId,
          call_id: callId,
          type: 'function_call',
          name: '',
          arguments: '',
        };

      const delta = typeof chunk.delta === 'string' ? chunk.delta : '';
      existing.arguments = (existing.arguments || '') + delta;

      if (existing.call_id) functionCallsById.set(existing.call_id, existing);
      if (outputIndex !== null) functionCallsByIndex.set(outputIndex, existing);
    }

    if (
      eventType === 'response.function_call_arguments.done' ||
      eventType === 'response.function_call.arguments.done'
    ) {
      const callId = cleanString(chunk.call_id || chunk.item_id);
      const existing = (callId ? functionCallsById.get(callId) : null) ||
        (outputIndex !== null ? functionCallsByIndex.get(outputIndex) : null);

      if (existing && typeof chunk.arguments === 'string') {
        existing.arguments = chunk.arguments;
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

  const outputText = outputParts.join('');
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
      (Array.isArray(item?.content) && item.content.some((c) => c?.type === 'function_call'))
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

function parseSseJsonResponse(text, label) {
  const chunks = [];
  const parser = createParser({
    onEvent(event) {
      const data = cleanString(event.data);

      if (!data || data === '[DONE]') {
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

const DEFAULT_CHAT_TIMEOUT_MS = 120_000;
const DEFAULT_STREAM_TIMEOUT_MS = 90_000;
const DEFAULT_OPENAI_MAX_RETRIES = 2;
const DEFAULT_OPENAI_RETRY_DELAY_MS = 400;
const MAX_RETRY_AFTER_MS = 5_000;

function bareModelId(model) {
  const raw = cleanString(model).toLowerCase();
  const slashIndex = raw.lastIndexOf('/');
  return slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
}

function isOpenAiReasoningModel(model) {
  const bare = bareModelId(model);
  return /^(?:o1|o3|o4)(?:$|[-_.:])|^gpt-5(?:$|[-_.:])/.test(bare);
}

function normalizeReasoningEffortForRequest(effort, options) {
  const raw = cleanString(effort).toLowerCase();
  if (!raw || raw === 'auto') return undefined;
  if (raw === 'xhigh' || raw === 'max') {
    const baseUrl = cleanString(options?.baseUrl).toLowerCase();
    const model = bareModelId(options?.model);
    const supportsExtendedEffort =
      baseUrl.includes('anthropic') ||
      model.startsWith('claude-') ||
      model.startsWith('gemini-');
    return supportsExtendedEffort ? raw : 'high';
  }
  return raw;
}

function sanitizeDeepStrings(value) {
  if (typeof value === 'string') {
    return toWellFormedText(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeDeepStrings);
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = sanitizeDeepStrings(item);
    }
    return result;
  }
  return value;
}

function applyCommonGenerationOptions(body, options, extra = {}) {
  const temperature = typeof extra?.temperature === 'number' && Number.isFinite(extra.temperature)
    ? extra.temperature
    : typeof options?.temperature === 'number' && Number.isFinite(options.temperature)
      ? options.temperature
      : undefined;
  const reasoningEffort = normalizeReasoningEffortForRequest(options?.reasoningEffort, options);
  const omitTemperature = isOpenAiReasoningModel(options?.model) || Boolean(reasoningEffort);

  if (temperature !== undefined && !omitTemperature) {
    body.temperature = temperature;
  }

  Object.keys(body).forEach((key) => body[key] === undefined && delete body[key]);
  return body;
}

function buildChatRequestBody(options, messages, extra = {}) {
  const body = applyCommonGenerationOptions({
    model: options.model,
    messages: messagesToChatCompletionsMessages(messages),
    stream: extra.stream,
    response_format: extra.responseFormat,
    tools: extra.tools,
    tool_choice: extra.toolChoice,
  }, options, extra);

  const reasoningEffort = normalizeReasoningEffortForRequest(options.reasoningEffort, options);
  if (reasoningEffort) {
    body.reasoning_effort = reasoningEffort;
  }

  const maxOutputTokens = Number.isFinite(options.maxOutputTokens) && options.maxOutputTokens > 0
    ? Math.trunc(options.maxOutputTokens)
    : Number.isFinite(extra.maxOutputTokens) && extra.maxOutputTokens > 0
      ? Math.trunc(extra.maxOutputTokens)
      : undefined;

  if (maxOutputTokens !== undefined) {
    if (isOpenAiReasoningModel(options.model)) {
      body.max_completion_tokens = maxOutputTokens;
    } else {
      body.max_tokens = maxOutputTokens;
    }
  }

  return body;
}

function attachmentToImageUrl(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;
  const kind = cleanString(attachment.kind);
  const mimeType = cleanString(attachment.mimeType).toLowerCase();
  const dataUrl = cleanString(attachment.dataUrl);

  if (!dataUrl || (kind !== 'image' && kind !== 'screenshot' && !mimeType.startsWith('image/'))) {
    return null;
  }

  if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(dataUrl)) {
    return null;
  }

  return dataUrl;
}

function attachmentTextSummary(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  return [
    cleanString(attachment.name),
    cleanString(attachment.summary),
    cleanString(attachment.textContent),
  ].filter(Boolean).join('\n');
}

function messagePlainTextWithAttachments(message) {
  const content = cleanString(message?.content);
  const attachmentText = (Array.isArray(message?.attachments) ? message.attachments : [])
    .map(attachmentTextSummary)
    .filter(Boolean)
    .join('\n\n');

  return [content, attachmentText ? `[Attachments]\n${attachmentText}` : '']
    .filter(Boolean)
    .join('\n\n');
}

function messagesToChatCompletionsMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => {
    const role = message?.role === 'assistant'
      ? 'assistant'
      : message?.role === 'system'
        ? 'system'
        : message?.role === 'tool'
          ? 'tool'
          : 'user';
    const text = messagePlainTextWithAttachments(message);

    if (role === 'tool') {
      const toolCallId = cleanString(message?.toolCallId || message?.tool_call_id);

      return toolCallId
        ? { role, tool_call_id: toolCallId, content: text || '{}' }
        : { role: 'user', content: `[Tool result]\n${text || '{}'}` };
    }

    const toolCalls = role === 'assistant' && Array.isArray(message?.toolCalls)
      ? message.toolCalls
        .map((toolCall, index) => {
          const id = cleanString(toolCall?.id) || `call_synth_${index}`;
          const name = cleanString(toolCall?.name);

          if (!id || !name) return null;
          return {
            id,
            type: 'function',
            ...((toolCall?.extraContent ?? toolCall?.extra_content) !== undefined ? { extra_content: toolCall.extraContent ?? toolCall.extra_content } : {}),
            function: {
              name,
              arguments: JSON.stringify(toolCall?.arguments && typeof toolCall.arguments === 'object'
                ? toolCall.arguments
                : {}),
            },
          };
        })
        .filter(Boolean)
      : [];

    if (role === 'assistant' && toolCalls.length > 0) {
      const reasoning = message?.reasoningContent ?? message?.reasoning_content;
      const extra = message?.extraContent ?? message?.extra_content;
      return {
        role, content: text || null, tool_calls: toolCalls,
        ...(typeof reasoning === 'string' && reasoning.trim() ? { reasoning_content: reasoning } : {}),
        ...(extra !== undefined ? { extra_content: extra } : {}),
      };
    }

    const imageParts = (Array.isArray(message?.attachments) ? message.attachments : [])
      .map(attachmentToImageUrl)
      .filter(Boolean)
      .map((url) => ({ type: 'image_url', image_url: { url } }));

    if (role === 'system' || imageParts.length === 0) {
      return { role, content: text };
    }

    return {
      role,
      content: [
        { type: 'text', text: text || 'Please inspect the attached image.' },
        ...imageParts,
      ],
    };
  });
}

function responseToolFromChatTool(tool) {
  if (!tool || typeof tool !== 'object') return tool;
  if (tool.type === 'function' && tool.function && typeof tool.function === 'object') {
    return {
      type: 'function',
      name: tool.function.name,
      description: tool.function.description,
      parameters: tool.function.parameters,
      strict: tool.function.strict,
    };
  }
  return tool;
}

function responseToolChoiceFromChatToolChoice(toolChoice) {
  if (!toolChoice || typeof toolChoice === 'string') return toolChoice;
  if (toolChoice.type === 'function' && toolChoice.function?.name) {
    return {
      type: 'function',
      name: toolChoice.function.name,
    };
  }
  return toolChoice;
}

function messagesToResponseInput(messages) {
  const instructions = [];
  const inputItems = [];

  for (const message of messages ?? []) {
    const role = message?.role === 'assistant'
      ? 'assistant'
      : message?.role === 'system'
        ? 'system'
        : message?.role === 'tool'
          ? 'tool'
          : 'user';
    const content = messagePlainTextWithAttachments(message);

    if (role === 'system') {
      if (content) instructions.push(content);
      continue;
    }

    if (role === 'tool') {
      const callId = cleanString(message?.toolCallId || message?.tool_call_id);

      if (callId) {
        inputItems.push({
          type: 'function_call_output',
          call_id: callId,
          output: content || '{}',
        });
      } else if (content) {
        inputItems.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `[Tool result]\n${content}` }] });
      }
      continue;
    }

    if (role === 'assistant' && Array.isArray(message?.rawReasoningItems)) {
      inputItems.push(...message.rawReasoningItems.filter((item) => item?.type === 'reasoning'));
    }

    const parts = [];
    if (content) {
      parts.push({ type: role === 'assistant' ? 'output_text' : 'input_text', text: content });
    }

    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) {
      const imageUrl = attachmentToImageUrl(attachment);
      if (imageUrl && role === 'user') {
        parts.push({ type: 'input_image', image_url: imageUrl });
      }
    }

    if (parts.length > 0) {
      inputItems.push({ type: 'message', role, content: parts });
    }

    if (role === 'assistant' && Array.isArray(message?.toolCalls)) {
      for (const [index, toolCall] of message.toolCalls.entries()) {
        const callId = cleanString(toolCall?.id) || `call_synth_${index}`;
        const name = cleanString(toolCall?.name);

        if (callId && name) {
          inputItems.push({
            type: 'function_call',
            call_id: callId,
            name,
            arguments: JSON.stringify(toolCall?.arguments && typeof toolCall.arguments === 'object'
              ? toolCall.arguments
              : {}),
          });
        }
      }
    }
  }

  return {
    instructions: instructions.join('\n\n'),
    input: inputItems.length > 0 ? inputItems : '',
  };
}

function responseInputMentionsJson(responseInput) {
  if (/\bjson\b/i.test(cleanString(responseInput?.instructions))) {
    return true;
  }
  const input = responseInput?.input;
  if (typeof input === 'string') {
    return /\bjson\b/i.test(input);
  }
  if (!Array.isArray(input)) {
    return false;
  }
  for (const item of input) {
    if (typeof item?.output === 'string' && /\bjson\b/i.test(item.output)) {
      return true;
    }
    if (Array.isArray(item?.content)) {
      for (const part of item.content) {
        if (typeof part?.text === 'string' && /\bjson\b/i.test(part.text)) {
          return true;
        }
      }
    }
  }
  return false;
}

function buildResponsesRequestBody(options, messages, extra = {}) {
  const responseInput = messagesToResponseInput(messages);
  const requiresJsonObject = extra.responseFormat?.type === 'json_object';
  let instructions = responseInput.instructions || '';
  if (requiresJsonObject && !responseInputMentionsJson(responseInput)) {
    instructions = instructions
      ? `${instructions}\n\nReturn valid JSON only.`
      : 'Return valid JSON only.';
  }
  const tools = Array.isArray(extra.tools) && extra.tools.length > 0
    ? extra.tools.map(responseToolFromChatTool)
    : undefined;
  const body = applyCommonGenerationOptions({
    model: options.model,
    input: responseInput.input,
    instructions: instructions || undefined,
    stream: extra.stream,
    text: extra.responseFormat ? { format: extra.responseFormat } : undefined,
    tools,
    tool_choice: responseToolChoiceFromChatToolChoice(extra.toolChoice),
  }, options, extra);

  const reasoning = {};
  const reasoningEffort = normalizeReasoningEffortForRequest(options.reasoningEffort, options);

  if (reasoningEffort) {
    reasoning.effort = reasoningEffort;
  }

  if (['auto', 'concise', 'detailed'].includes(extra.reasoningSummary)) {
    reasoning.summary = extra.reasoningSummary;
  }

  if (Object.keys(reasoning).length > 0) {
    body.reasoning = reasoning;
  }

  const maxOutputTokens = Number.isFinite(options.maxOutputTokens) && options.maxOutputTokens > 0
    ? Math.trunc(options.maxOutputTokens)
    : Number.isFinite(extra.maxOutputTokens) && extra.maxOutputTokens > 0
      ? Math.trunc(extra.maxOutputTokens)
      : undefined;

  if (maxOutputTokens !== undefined) {
    body.max_output_tokens = maxOutputTokens;
  }

  return body;
}

function isRetryableHttpStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isRetryableNetworkError(error, externalSignal) {
  if (externalSignal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') {
    return false;
  }
  const code = cleanString(error?.cause?.code || error?.code).toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
    return true;
  }
  const msg = cleanString(error?.message).toLowerCase();
  return msg.includes('fetch failed') || msg.includes('network') || msg.includes('socket');
}

function parseRetryAfterMs(response) {
  const raw = cleanString(response?.headers?.get?.('retry-after'));
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > Date.now()) {
    return Math.min(MAX_RETRY_AFTER_MS, dateMs - Date.now());
  }
  return 0;
}

function shouldDowngradeJsonObjectFormat(status, errorText) {
  if (status !== 400) return false;
  if (/context.?length|maximum context|max.?tokens|quota|balance|insufficient|api.?key|unauthorized|invalid.?model|model.?not.?found/i.test(errorText)) {
    return false;
  }
  return true;
}

function waitWithSignal(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('AGENT_MODEL_ABORTED: Model request was cancelled.');
      err.name = 'AbortError';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function openAiChat(options, messages, extra = {}) {
  const apiMode = normalizeApiMode(options?.apiMode);
  const label = apiMode === 'responses' ? 'OpenAI-compatible responses' : 'OpenAI-compatible chat';
  let currentExtra = extra;
  let downgradedJsonFormat = false;
  const hasJsonObjectFormat = extra.responseFormat?.type === 'json_object';
  const timeoutMs = Number.isFinite(extra.timeoutMs) && extra.timeoutMs > 0
    ? Math.trunc(extra.timeoutMs)
    : extra.stream
      ? DEFAULT_STREAM_TIMEOUT_MS
      : DEFAULT_CHAT_TIMEOUT_MS;
  const maxRetries = Number.isFinite(extra.maxRetries) && extra.maxRetries >= 0
    ? Math.trunc(extra.maxRetries)
    : DEFAULT_OPENAI_MAX_RETRIES;
  const retryDelayMs = Number.isFinite(extra.retryDelayMs) && extra.retryDelayMs >= 0
    ? Math.trunc(extra.retryDelayMs)
    : DEFAULT_OPENAI_RETRY_DELAY_MS;

  const endpoint = completionEndpoint(options);
  const headers = { 'Content-Type': 'application/json' };
  const apiKey = cleanString(options?.apiKey);
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  let attempt = 0;
  while (true) {
    const rawBody = apiMode === 'responses'
      ? buildResponsesRequestBody(options, messages, currentExtra)
      : buildChatRequestBody(options, messages, currentExtra);
    const body = sanitizeDeepStrings(rawBody);

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          timeoutController.abort();
        }, timeoutMs)
      : null;
    const signal = extra.signal && timeoutTimer && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([extra.signal, timeoutController.signal])
      : extra.signal ?? (timeoutTimer ? timeoutController.signal : undefined);

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (timedOut) {
        const timeoutErr = new Error('Timeout');
        timeoutErr.name = 'TimeoutError';
        throw modelRequestError(timeoutErr, endpoint, extra.signal);
      }
      if (attempt < maxRetries && isRetryableNetworkError(error, extra.signal)) {
        attempt += 1;
        await waitWithSignal(retryDelayMs * 2 ** (attempt - 1), extra.signal);
        continue;
      }
      throw modelRequestError(error, endpoint, extra.signal);
    }

    if (extra.stream) {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (!response.ok && isRetryableHttpStatus(response.status) && attempt < maxRetries) {
        const retryAfterMs = parseRetryAfterMs(response);
        await response.body?.cancel?.().catch(() => {});
        attempt += 1;
        await waitWithSignal(retryAfterMs || retryDelayMs * 2 ** (attempt - 1), extra.signal);
        continue;
      }
      return response;
    }

    try {
      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        if (hasJsonObjectFormat && !downgradedJsonFormat && shouldDowngradeJsonObjectFormat(response.status, errorText)) {
          downgradedJsonFormat = true;
          const { responseFormat: _dropped, ...restExtra } = currentExtra;
          currentExtra = restExtra;
          continue;
        }
        if (isRetryableHttpStatus(response.status) && attempt < maxRetries) {
          const retryAfterMs = parseRetryAfterMs(response);
          attempt += 1;
          await waitWithSignal(retryAfterMs || retryDelayMs * 2 ** (attempt - 1), extra.signal);
          continue;
        }
        throw new Error(`${label} HTTP ${response.status}: ${errorText}`);
      }

      return await readRequestJson(response, label);
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
  }
}

async function listOpenAiModels(options) {
  const endpoint = modelsEndpoint(options.baseUrl);
  const headers = {};
  const apiKey = cleanString(options.apiKey);

  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const response = await fetch(endpoint, {
    method: 'GET',
    headers,
  });
  const data = await readRequestJson(response, 'OpenAI-compatible models');
  const models = (Array.isArray(data?.data) ? data.data : [])
    .map((item) => ({
      id: cleanString(typeof item === 'string' ? item : item?.id),
      ownedBy: cleanString(item?.owned_by || item?.ownedBy) || undefined,
      created: typeof item?.created === 'number' && Number.isFinite(item.created)
        ? item.created
        : undefined,
    }))
    .filter((item) => item.id)
    .sort((left, right) => left.id.localeCompare(right.id));

  return {
    endpoint,
    models,
  };
}

function stripThinkBlocksFromText(text) {
  const source = String(text ?? '');
  const withoutClosedBlocks = source.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  const openThinkMatch = withoutClosedBlocks.match(/<think\b[^>]*>/i);

  if (!openThinkMatch || openThinkMatch.index === undefined) {
    return withoutClosedBlocks;
  }

  return withoutClosedBlocks.slice(0, openThinkMatch.index).trim();
}

function pickChatText(data) {
  const outputText = stripThinkBlocksFromText(data?.output_text);
  if (outputText) return outputText;

  const chatText = stripThinkBlocksFromText(data?.choices?.[0]?.message?.content);
  if (chatText) return chatText;

  const responseParts = [];

  for (const outputItem of Array.isArray(data?.output) ? data.output : []) {
    if (cleanString(outputItem?.type).toLowerCase().includes('reason')) {
      continue;
    }

    for (const contentItem of Array.isArray(outputItem?.content) ? outputItem.content : []) {
      if (cleanString(contentItem?.type).toLowerCase().includes('reason')) {
        continue;
      }

      const text = cleanString(contentItem?.text || contentItem?.content);
      if (text) responseParts.push(text);
    }
  }

  return stripThinkBlocksFromText(responseParts.join('\n'));
}

function parseToolArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;

  const raw = cleanString(value);
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    try {
      return parseJsonObject(raw);
    } catch {
      return {};
    }
  }
}

function shouldDowngradeToolCalling(status, errorText) {
  if (![400, 404, 422, 501].includes(status)) return false;
  const text = String(errorText ?? '').toLowerCase().replace(/[-_]+/g, ' ');
  if (/context\s+length|maximum\s+context|max\s+tokens|quota|balance|insufficient|api\s+key|unauthorized|invalid\s+model|model\s+not\s+found|rate\s+limit/.test(text)) return false;
  return /tool|function.?call|not\s+support|unsupported/.test(text);
}

function pickToolCalls(data) {
  const calls = [];
  const message = data?.choices?.[0]?.message;

  for (const toolCall of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
    const fn = toolCall?.function || toolCall?.custom;
    const name = cleanString(fn?.name);
    const rawArguments = fn?.arguments ?? fn?.input;

    if (!name) continue;

    calls.push({
      id: cleanString(toolCall?.id) || `call_synth_${calls.length}`,
      ...(toolCall?.extra_content !== undefined ? { extraContent: toolCall.extra_content } : {}),
      type: cleanString(toolCall?.type) || 'function',
      name,
      arguments: parseToolArguments(rawArguments),
      rawArguments,
    });
  }

  if (message?.function_call) {
    const name = cleanString(message.function_call.name);

    if (name) {
      calls.push({
        id: `call_synth_${calls.length}`,
        ...(message.function_call.extra_content !== undefined ? { extraContent: message.function_call.extra_content } : {}),
        type: 'function',
        name,
        arguments: parseToolArguments(message.function_call.arguments),
        rawArguments: message.function_call.arguments,
      });
    }
  }

  for (const outputItem of Array.isArray(data?.output) ? data.output : []) {
    const type = cleanString(outputItem?.type);
    const name = cleanString(outputItem?.name || outputItem?.function?.name);
    const rawArguments = outputItem?.arguments ?? outputItem?.function?.arguments;

    if (type === 'function_call' && name) {
      calls.push({
        id: cleanString(outputItem?.call_id || outputItem?.id) || `call_synth_${calls.length}`,
        type,
        name,
        arguments: parseToolArguments(rawArguments),
        rawArguments,
      });
    }

    for (const contentItem of Array.isArray(outputItem?.content) ? outputItem.content : []) {
      const contentType = cleanString(contentItem?.type);
      const contentName = cleanString(contentItem?.name || contentItem?.function?.name);
      const contentRawArguments = contentItem?.arguments ?? contentItem?.function?.arguments;

      if (contentType === 'function_call' && contentName) {
        calls.push({
          id: cleanString(contentItem?.call_id || contentItem?.id) || `call_synth_${calls.length}`,
          type: contentType,
          name: contentName,
          arguments: parseToolArguments(contentRawArguments),
          rawArguments: contentRawArguments,
        });
      }
    }
  }

  return calls;
}

function collectTextValues(value, depth = 0) {
  if (depth > 4 || value == null) return [];
  if (typeof value === 'string') return [cleanString(value)].filter(Boolean);
  if (Array.isArray(value)) return value.flatMap((item) => collectTextValues(item, depth + 1));
  if (typeof value !== 'object') return [];

  return [
    value.text,
    value.content,
    value.summary,
    value.reasoning,
    value.thinking,
    value.reasoning_content,
    value.reasoningContent,
  ].flatMap((item) => collectTextValues(item, depth + 1));
}

function collectReasoningSummaryValues(value, depth = 0) {
  if (depth > 5 || value == null) return [];
  if (typeof value === 'string') return [cleanString(value)].filter(Boolean);
  if (Array.isArray(value)) return value.flatMap((item) => collectReasoningSummaryValues(item, depth + 1));
  if (typeof value !== 'object') return [];

  const type = cleanString(value.type).toLowerCase();
  const parts = [];

  if (
    type === 'summary_text' ||
    type === 'reasoning_summary_text' ||
    type.includes('reasoning_summary')
  ) {
    parts.push(...collectTextValues(value.text || value.content));
  }

  if (value.summary !== undefined) {
    parts.push(...collectReasoningSummaryValues(value.summary, depth + 1));
  }

  return parts;
}

function extractThinkBlocks(text) {
  const source = String(text ?? '');
  const blocks = [];
  const closedPattern = /<think\b[^>]*>([\s\S]*?)<\/think>/gi;
  let match;

  while ((match = closedPattern.exec(source)) !== null) {
    const value = cleanString(match[1]);
    if (value) blocks.push(value);
  }

  return blocks;
}

function pickChatThinking(data) {
  const parts = [];
  const message = data?.choices?.[0]?.message;

  if (message) {
    parts.push(
      ...collectTextValues(message.reasoning_content),
      ...collectTextValues(message.reasoningContent),
      ...collectReasoningSummaryValues(message.reasoning),
      ...(typeof message.reasoning === 'string' ? collectTextValues(message.reasoning) : []),
      ...collectTextValues(message.thinking),
      ...extractThinkBlocks(message.content),
    );
  }

  for (const outputItem of Array.isArray(data?.output) ? data.output : []) {
    const outputType = cleanString(outputItem?.type).toLowerCase();

    if (outputType.includes('reason')) {
      parts.push(...collectReasoningSummaryValues(outputItem));
    }

    for (const contentItem of Array.isArray(outputItem?.content) ? outputItem.content : []) {
      const contentType = cleanString(contentItem?.type).toLowerCase();

      if (contentType.includes('summary')) {
        parts.push(...collectReasoningSummaryValues(contentItem));
      }
    }
  }

  parts.push(...extractThinkBlocks(data?.output_text));

  const seen = new Set();
  return parts
    .map((part) => cleanString(part).replace(/<\/?think\b[^>]*>/gi, '').trim())
    .filter((part) => part && !seen.has(part) && seen.add(part))
    .join('\n\n')
    .trim();
}

function pickStreamTextDelta(data, apiMode) {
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

function pickStreamThinkingDelta(data, apiMode) {
  const rawText = (value) => (typeof value === 'string' ? value : '');

  if (normalizeApiMode(apiMode) === 'responses') {
    const eventType = cleanString(data?.type).toLowerCase();

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_summary.delta' ||
      eventType.includes('reasoning_summary')
    ) {
      return rawText(data?.delta) || rawText(data?.text) || rawText(data?.summary?.text);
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
  const externalSignal = options?.signal;
  const allowEmpty = options?.allowEmpty === true;
  const chunks = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let upstreamError = null;

  const markUpstreamError = (message) => {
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

      if (!data || data === '[DONE]') {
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
    let timer = null;
    let onAbort = null;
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
    if (
      upstreamError ||
      error?.isUpstreamStreamError ||
      error?.name === 'AbortError' ||
      error?.name === 'TimeoutError'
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

function parseJsonObject(text) {
  const raw = cleanString(text);
  if (!raw) throw new Error('Model returned empty content');

  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/```(?:json)?\s*([\s\S]*?)```/i) || raw.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
    if (match) return JSON.parse(match[1]);
    throw new Error(`Model returned non-JSON content: ${raw.slice(0, 240)}`);
  }
}

// MinerU 从 PDF 数学符号/公式里可能解析出**落单的 UTF-16 代理字符**（例如 "\udc45"）。
// JSON.stringify 会把它原样转义成 "\udc45"，OpenAI 兼容网关（如 SiliconFlow）会判定
// 参数非法并整批返回 400 {"code":20015}，导致该文档的 RAG 索引永远建不完
// （且报错信息看不出是文本问题）。这里只修复落单的代理码位——成对代理是正常字符
// （emoji、扩展汉字），必须原样保留。
function toWellFormedText(value) {
  if (typeof value !== 'string' || !/[\uD800-\uDFFF]/.test(value)) {
    return value;
  }

  if (typeof value.toWellFormed === 'function') {
    return value.toWellFormed();
  }

  let output = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);

    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index] + value[index + 1];
        index += 1;
        continue;
      }
      output += '\uFFFD';
      continue;
    }

    if (code >= 0xdc00 && code <= 0xdfff) {
      output += '\uFFFD';
      continue;
    }

    output += value[index];
  }

  return output;
}

async function embedTexts(texts, embedding) {
  const body = {
    model: embedding.model,
    input: Array.isArray(texts)
      ? texts.map((text) => toWellFormedText(text))
      : toWellFormedText(texts),
  };

  if (embedding.dimensions) {
    body.dimensions = embedding.dimensions;
  }

  const headers = {
    'Content-Type': 'application/json',
  };
  const apiKey = cleanString(embedding?.apiKey);
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const endpoint = embeddingsEndpoint(embedding.baseUrl);
  const serializedBody = JSON.stringify(body);
  const timeoutMs = Math.max(5, (embedding.timeoutSeconds ?? 30)) * 1000;
  const maxRetries = Number.isInteger(embedding?.maxRetries) && embedding.maxRetries >= 0
    ? embedding.maxRetries
    : 2;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (embedding?.signal?.aborted) {
      const aborted = new Error('Embedding request was cancelled.');
      aborted.name = 'AbortError';
      throw aborted;
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = embedding?.signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([embedding.signal, timeoutSignal])
      : timeoutSignal;

    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: serializedBody,
        signal,
      });
    } catch (error) {
      if (attempt < maxRetries && isRetryableNetworkError(error, embedding?.signal)) {
        const delayMs = Math.min(4000, 400 * (2 ** attempt));
        await waitWithSignal(delayMs, embedding?.signal);
        continue;
      }
      throw error;
    }

    if (!response.ok && attempt < maxRetries && isRetryableHttpStatus(response.status)) {
      const retryAfterMs = parseRetryAfterMs(response);
      const delayMs = retryAfterMs > 0 ? retryAfterMs : Math.min(4000, 400 * (2 ** attempt));
      await response.text().catch(() => '');
      await waitWithSignal(delayMs, embedding?.signal);
      continue;
    }

    const data = await readRequestJson(response, 'Embedding');
    return (data.data ?? [])
      .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
      .map((item) => item.embedding);
  }

  return [];
}

const MAX_ZIP_ENTRY_COUNT = 5000;
const MAX_ZIP_ENTRY_BYTES = 512 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const WINDOWS_RESERVED_BASENAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  ...Array.from({ length: 9 }, (_, index) => `com${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `lpt${index + 1}`),
]);

/** MinerU 云端下载的 zip 是外部输入：拒绝穿越、设备名、NTFS 数据流与超限解压。 */
function assertSafeZipEntryName(entryName) {
  const normalized = String(entryName ?? '').replace(/\\/g, '/');
  if (!normalized || normalized.includes('\0')) {
    throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
  }

  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.' || segment === '..') {
      throw new Error(`Illegal MinerU zip entry path: ${normalized}`);
    }
    if (segment.includes(':')) {
      throw new Error(`Illegal MinerU zip entry name (alternate data stream): ${normalized}`);
    }
    if (process.platform === 'win32' && /[. ]$/.test(segment)) {
      throw new Error(`Illegal MinerU zip entry name (trailing dot or space): ${normalized}`);
    }
    const baseName = segment.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED_BASENAMES.has(baseName)) {
      throw new Error(`Illegal MinerU zip entry name (reserved device name): ${normalized}`);
    }
  }

  return normalized;
}

function extractLayoutTailMetadata(bufferOrTailString) {
  const tail = Buffer.isBuffer(bufferOrTailString)
    ? bufferOrTailString.subarray(Math.max(0, bufferOrTailString.length - 512)).toString('utf8')
    : String(bufferOrTailString ?? '').slice(-512);
  const readJsonValue = (key) => {
    const match = tail.match(new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*"|true|false|null|-?\\d+(?:\\.\\d+)?)`));
    if (!match) return undefined;
    try {
      return JSON.parse(match[1]);
    } catch {
      return undefined;
    }
  };
  const backend = readJsonValue('_backend');
  const ocrEnable = readJsonValue('_ocr_enable');
  const version = readJsonValue('_version_name');
  return {
    mineruBackend: typeof backend === 'string' ? backend : undefined,
    mineruOcrEnable: typeof ocrEnable === 'boolean' ? ocrEnable : undefined,
    mineruVersion: typeof version === 'string' ? version : undefined,
  };
}

async function readZipWithAdm(zipBytes, extractDir, options = {}) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(Buffer.from(zipBytes));
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory);

  if (entries.length > MAX_ZIP_ENTRY_COUNT) {
    throw new Error(`MinerU zip contains too many files: ${entries.length} > ${MAX_ZIP_ENTRY_COUNT}`);
  }

  const zipEntries = entries.map((entry) => String(entry.entryName).replace(/\\/g, '/'));
  let contentJsonText = null;
  let middleJsonText = null;
  let markdownText = null;
  let contentJsonPath = null;
  let middleJsonPath = null;
  let markdownPath = null;
  let layoutJsonPath = null;
  let layoutTailMetadata = {};
  let totalBytes = 0;

  await fsp.mkdir(extractDir, { recursive: true });

  for (const entry of entries) {
    const normalized = assertSafeZipEntryName(entry.entryName);
    const declaredSize = Number(entry.header?.size) || 0;

    if (declaredSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`MinerU zip entry is too large: ${normalized} (${declaredSize} bytes)`);
    }
    totalBytes += declaredSize;
    if (totalBytes > MAX_ZIP_TOTAL_BYTES) {
      throw new Error(
        `MinerU zip expands beyond ${MAX_ZIP_TOTAL_BYTES} bytes; refusing to extract.`,
      );
    }

    const lower = normalized.toLowerCase();
    if (options.skipOriginPdf === true && lower.endsWith('_origin.pdf')) {
      continue;
    }

    const data = entry.getData();

    if (data.length > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`MinerU zip entry is too large after extraction: ${normalized}`);
    }

    const isLayoutJson = lower.endsWith('layout.json');
    const isJson = lower.endsWith('.json');
    const isMarkdown = lower.endsWith('.md');
    if (isLayoutJson) {
      layoutJsonPath = path.join(extractDir, normalized);
      layoutTailMetadata = extractLayoutTailMetadata(data);
    }

    const outputPath = path.join(extractDir, normalized);
    await fsp.mkdir(path.dirname(outputPath), { recursive: true });
    await fsp.writeFile(outputPath, data);

    const text = !isLayoutJson && (isJson || isMarkdown) ? data.toString('utf8') : null;

    if (lower.endsWith('content_list_v2.json') || (!contentJsonText && lower.includes('content_list') && isJson)) {
      contentJsonText = text;
      contentJsonPath = outputPath;
    }

    if (lower.endsWith('middle.json') || (!middleJsonText && lower.includes('middle') && isJson)) {
      middleJsonText = text;
      middleJsonPath = outputPath;
    }

    if (lower.endsWith('full.md') || (!markdownText && isMarkdown)) {
      markdownText = text;
      markdownPath = outputPath;
    }
  }

  if (
    !middleJsonText
    && layoutJsonPath
    && (contentJsonText == null || !isValidJsonText(contentJsonText))
  ) {
    const layoutStat = await fsp.stat(layoutJsonPath);
    if (layoutStat.size > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`MinerU zip entry is too large after extraction: ${path.basename(layoutJsonPath)}`);
    }
    middleJsonText = await fsp.readFile(layoutJsonPath, 'utf8');
    middleJsonPath = layoutJsonPath;
  }

  return {
    contentJsonText,
    middleJsonText,
    markdownText,
    assetRootDir: extractDir,
    contentJsonPath,
    middleJsonPath,
    markdownPath,
    layoutJsonPath,
    zipEntries,
    ...layoutTailMetadata,
  };
}

function isValidJsonText(value) {
  if (typeof value !== 'string') return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  AGENT_STREAM_EVENT,
  MINERU_API_BASE,
  QA_STREAM_EVENT,
  buildChatRequestBody,
  buildResponsesRequestBody,
  chatEndpoint,
  cleanString,
  completionEndpoint,
  embedTexts,
  extractLayoutTailMetadata,
  embeddingsEndpoint,
  ensureFile,
  fileNameFromPath,
  hashBytes,
  hashFile,
  id,
  isOpenAiReasoningModel,
  isPdf,
  listOpenAiModels,
  mergeOpenAiStreamChunks,
  messagesToChatCompletionsMessages,
  messagesToResponseInput,
  modelRequestError,
  modelsEndpoint,
  normalizeApiMode,
  now,
  openAiChat,
  parseJsonObject,
  parseMineruTokens,
  pathExists,
  pickChatThinking,
  pickChatText,
  pickStreamThinkingDelta,
  normalizeResponsesFinishStatus,
  pickToolCalls,
  pickStreamTextDelta,
  readOpenAiStreamResponse,
  readJson,
  readRequestJson,
  readZipWithAdm,
  safeFileName,
  shouldDowngradeToolCalling,
  toError,
  toWellFormedText,
  writeJson,
  writeJsonSync,
};
