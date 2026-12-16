/** @param {unknown} value */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} model */
function bareModelId(model) {
  const raw = cleanString(model).toLowerCase();
  const slashIndex = raw.lastIndexOf('/');
  return slashIndex >= 0 ? raw.slice(slashIndex + 1) : raw;
}

/** @param {unknown} model */
function isOpenAiReasoningModel(model) {
  const bare = bareModelId(model);
  return /^(?:o1|o3|o4)(?:$|[-_.:])|^gpt-5(?:$|[-_.:])/.test(bare);
}

/**
 * @param {unknown} effort
 * @param {Record<string, any> | null | undefined} options
 */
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

/**
 * @param {Record<string, any>} body
 * @param {Record<string, any> | null | undefined} options
 * @param {Record<string, any>} [extra]
 */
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

/** @param {any} attachment */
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

/** @param {any} attachment */
function attachmentTextSummary(attachment) {
  if (!attachment || typeof attachment !== 'object') return '';
  return [
    cleanString(attachment.name),
    cleanString(attachment.summary),
    cleanString(attachment.textContent),
  ].filter(Boolean).join('\n');
}

/** @param {any} message */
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

/** @param {Array<Record<string, any>> | null | undefined} messages */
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
        .map((/** @type {any} */ toolCall, /** @type {number} */ index) => {
          const callId = cleanString(toolCall?.id) || `call_synth_${index}`;
          const name = cleanString(toolCall?.name);

          if (!callId || !name) return null;
          return {
            id: callId,
            type: 'function',
            ...((toolCall?.extraContent ?? toolCall?.extra_content) !== undefined
              ? { extra_content: toolCall.extraContent ?? toolCall.extra_content }
              : {}),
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
        role,
        content: text || null,
        tool_calls: toolCalls,
        ...(typeof reasoning === 'string' && reasoning.trim() ? { reasoning_content: reasoning } : {}),
        ...(extra !== undefined ? { extra_content: extra } : {}),
      };
    }

    const imageParts = (Array.isArray(message?.attachments) ? message.attachments : [])
      .map(attachmentToImageUrl)
      .filter(Boolean)
      .map((/** @type {string} */ url) => ({ type: 'image_url', image_url: { url } }));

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

/**
 * @param {Record<string, any>} options
 * @param {Array<Record<string, any>>} messages
 * @param {Record<string, any>} [extra]
 */
function buildChatRequestBody(options, messages, extra = {}) {
  const body = applyCommonGenerationOptions({
    model: options.model,
    messages: messagesToChatCompletionsMessages(messages),
    ...(extra.translationOptions ? { translation_options: extra.translationOptions } : {}),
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

/** @param {any} tool */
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

/** @param {any} toolChoice */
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

/** @param {Array<Record<string, any>> | null | undefined} messages */
function messagesToResponseInput(messages) {
  /** @type {string[]} */
  const instructions = [];
  /** @type {Array<Record<string, any>>} */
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
      inputItems.push(...message.rawReasoningItems.filter((/** @type {any} */ item) => item?.type === 'reasoning'));
    }

    /** @type {Array<Record<string, any>>} */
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

/** @param {{ instructions?: string; input?: any }} responseInput */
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

/**
 * @param {Record<string, any>} options
 * @param {Array<Record<string, any>>} messages
 * @param {Record<string, any>} [extra]
 */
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

  /** @type {Record<string, any>} */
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

module.exports = {
  applyCommonGenerationOptions,
  bareModelId,
  buildChatRequestBody,
  buildResponsesRequestBody,
  isOpenAiReasoningModel,
  messagesToChatCompletionsMessages,
  messagesToResponseInput,
  normalizeReasoningEffortForRequest,
};
