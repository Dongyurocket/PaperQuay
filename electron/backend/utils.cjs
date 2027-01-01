const { cleanString, toError, now, id, writeJsonSync, pickChatText } = require('./textUtils.cjs');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  mergeOpenAiStreamChunks,
  normalizeApiMode,
  normalizeResponsesFinishStatus,
  pickStreamTextDelta,
  pickStreamThinkingDelta,
  readOpenAiStreamResponse,
} = require('./sseStreamParser.cjs');
const {
  buildChatRequestBody,
  buildResponsesRequestBody,
  chatEndpoint,
  completionEndpoint,
  embedTexts,
  embeddingsEndpoint,
  isOpenAiReasoningModel,
  listOpenAiModels,
  messagesToChatCompletionsMessages,
  messagesToResponseInput,
  modelRequestError,
  modelsEndpoint,
  openAiChat,
  readRequestJson,
  toWellFormedText,
} = require('./openAiTransport.cjs');
/** @param {Buffer | string} value */
function extractLayoutTailMetadata(value) {
  return require('./zipExtractor.cjs').extractLayoutTailMetadata(value);
}

/** @param {Buffer | Uint8Array} bytes @param {string} directory @param {any} [options] */
function readZipWithAdm(bytes, directory, options = {}) {
  return require('./zipExtractor.cjs').readZipWithAdm(bytes, directory, options);
}

const QA_STREAM_EVENT = 'paperquay://qa-stream';
const AGENT_STREAM_EVENT = 'paperquay://agent-stream';
const MINERU_API_BASE = 'https://mineru.net/api/v4';

/** @param {unknown} raw */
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

/**
 * @param {unknown} name
 * @param {string} [fallback]
 */
function safeFileName(name, fallback = 'paper.pdf') {
  const cleaned = cleanString(name) || fallback;
  return cleaned.replace(/[\\/:*?"<>|]+/g, '_');
}

/** @param {unknown} filePath */
function fileNameFromPath(filePath) {
  return path.basename(String(filePath || '')) || 'paper.pdf';
}

/** @param {unknown} filePath */
function isPdf(filePath) {
  return String(filePath || '').trim().toLowerCase().endsWith('.pdf');
}

/**
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {any}
 */
function readJson(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * @param {string} filePath
 * @param {unknown} value
 */
async function writeJson(filePath, value) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, JSON.stringify(value, null, 2), 'utf8');
}

/** @param {string} filePath */
async function pathExists(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** @param {string} filePath */
async function ensureFile(filePath) {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a file: ${filePath}`);
  }
}

/** @param {Buffer | Uint8Array | string} bytes */
function hashBytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** @param {string} filePath */
async function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);

    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** @param {unknown} text */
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

/** @param {unknown} value */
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

/**
 * @param {number} status
 * @param {unknown} errorText
 */
function shouldDowngradeToolCalling(status, errorText) {
  if (![400, 404, 422, 501].includes(status)) return false;
  const text = String(errorText ?? '').toLowerCase().replace(/[-_]+/g, ' ');
  if (/context\s+length|maximum\s+context|max\s+tokens|quota|balance|insufficient|api\s+key|unauthorized|invalid\s+model|model\s+not\s+found|rate\s+limit/.test(text)) return false;
  return /tool|function.?call|not\s+support|unsupported/.test(text);
}

let syntheticToolCallSeq = 0;

/** @param {number} index */
function nextSyntheticToolCallId(index) {
  syntheticToolCallSeq += 1;
  return `call_synth_${syntheticToolCallSeq}_${index}`;
}

/** @param {Record<string, any> | null | undefined} data */
function pickToolCalls(data) {
  /** @type {Array<Record<string, any>>} */
  const calls = [];
  const message = data?.choices?.[0]?.message;

  for (const toolCall of Array.isArray(message?.tool_calls) ? message.tool_calls : []) {
    const fn = toolCall?.function || toolCall?.custom;
    const name = cleanString(fn?.name);
    const rawArguments = fn?.arguments ?? fn?.input;

    if (!name) continue;

    calls.push({
      id: cleanString(toolCall?.id) || nextSyntheticToolCallId(calls.length),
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
        id: nextSyntheticToolCallId(calls.length),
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
        id: cleanString(outputItem?.call_id || outputItem?.id) || nextSyntheticToolCallId(calls.length),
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
          id: cleanString(contentItem?.call_id || contentItem?.id) || nextSyntheticToolCallId(calls.length),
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

/**
 * @param {any} value
 * @param {number} [depth]
 * @returns {string[]}
 */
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

/**
 * @param {any} value
 * @param {number} [depth]
 * @returns {string[]}
 */
function collectReasoningSummaryValues(value, depth = 0) {
  if (depth > 5 || value == null) return [];
  if (typeof value === 'string') return [cleanString(value)].filter(Boolean);
  if (Array.isArray(value)) return value.flatMap((item) => collectReasoningSummaryValues(item, depth + 1));
  if (typeof value !== 'object') return [];

  const type = cleanString(value.type).toLowerCase();
  /** @type {string[]} */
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

/** @param {unknown} text */
function extractThinkBlocks(text) {
  const source = String(text ?? '');
  /** @type {string[]} */
  const blocks = [];
  const closedPattern = /<think\b[^>]*>([\s\S]*?)<\/think>/gi;
  /** @type {RegExpExecArray | null} */
  let match;

  while ((match = closedPattern.exec(source)) !== null) {
    const value = cleanString(match[1]);
    if (value) blocks.push(value);
  }

  return blocks;
}

/** @param {Record<string, any> | null | undefined} data */
function pickChatThinking(data) {
  /** @type {string[]} */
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
