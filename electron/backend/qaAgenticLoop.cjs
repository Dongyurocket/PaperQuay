'use strict';

const { createEvidenceRegistry } = require('./qaEvidenceRegistry.cjs');
const { createQaRetrievalToolbox, getToolDefinitions } = require('./qaRetrievalToolbox.cjs');
const { buildQaMessages } = require('./prompts/qaPrompt.cjs');
const utils = require('./utils.cjs');

const TOOL_CAPABILITY_CACHE_TTL_MS = 30 * 60 * 1000;
const ADAPTIVE_REQUEST_OPTION_KEYS = Object.freeze([
  'enabled',
  'maxRounds',
  'maxToolCalls',
  'totalTimeoutMs',
  'scopeMode',
  'currentDocumentKey',
  'allowedPaperIds',
  'papers',
  'scopePapers',
  'embedding',
  'embeddingModelKey',
  'supportsVision',
  'includeNotes',
  'includeFigure',
  'includeGraph',
  'outlineSnapshot',
  'referencesSnapshot',
  'figureSnapshot',
  'notesSnapshot',
  'graphSnapshot',
  'mineruSnapshot',
  'sourceSignature',
  'sourceType',
  'seedCitations',
  'contextWindow',
  'usedContextTokens',
  'reservedOutputTokens',
  'maxEvidenceTokens',
  'fallbackMessages',
]);

/**
 * 仅从渲染层 `adaptiveRetrieval` 透传纯数据白名单字段，阻断伪造主进程受信依赖
 * （如 `appPaths`/`store`/`noteStore`/`ragStore`/`knowledgeService`/`excludedRagKeys`）。
 * @param {any} adaptive
 * @returns {Record<string, any>}
 */
function pickAdaptiveRequestOptions(adaptive) {
  /** @type {Record<string, any>} */
  const picked = {};
  if (!adaptive || typeof adaptive !== 'object' || Array.isArray(adaptive)) return picked;
  for (const key of ADAPTIVE_REQUEST_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(adaptive, key) && adaptive[key] !== undefined) {
      picked[key] = adaptive[key];
    }
  }
  return picked;
}
const unsupportedEndpoints = new Map();
/** @param {any} [options] */
const endpointKey = (options = {}) => JSON.stringify([String(options.baseUrl ?? '').trim().replace(/\/+$/, ''), options.model ?? '', options.apiMode ?? 'chat_completions']);
function clearToolCapabilityCache() { unsupportedEndpoints.clear(); }
function markToolCallingUnsupported(options, now = Date.now()) {
  unsupportedEndpoints.set(endpointKey(options), now + TOOL_CAPABILITY_CACHE_TTL_MS);
}
function isToolCallingUnsupported(options, now = Date.now()) {
  const key = endpointKey(options);
  const expiresAt = unsupportedEndpoints.get(key);
  if (expiresAt === undefined) return false;
  if (now >= expiresAt) {
    unsupportedEndpoints.delete(key);
    return false;
  }
  return true;
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  return value;
}
function clamp(value, fallback, min, max) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? Math.trunc(value) : fallback));
}
function aborted() { const error = new Error('QA request aborted'); error.name = 'AbortError'; return error; }
function totalTimeoutError(timeoutMs) {
  /** @type {Error & { code?: string }} */
  const error = new Error(`QA_TOTAL_TIMEOUT: Adaptive QA exceeded total timeout (${timeoutMs}ms).`);
  error.name = 'TimeoutError';
  error.code = 'QA_TOTAL_TIMEOUT';
  return error;
}

/**
 * @param {{ options?: any, context?: any, streamEvent?: (payload: any) => void, signal?: AbortSignal, deps?: any }} params
 */
async function runAdaptiveQaLoop({ options = {}, context = {}, streamEvent = () => {}, signal, deps = {} }) {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const adaptive = pickAdaptiveRequestOptions(options.adaptiveRetrieval);
  const trustedContext = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const maxRounds = clamp(adaptive.maxRounds, 4, 2, 6);
  const maxToolCalls = clamp(adaptive.maxToolCalls, 10, 1, Math.min(16, maxRounds * 3));
  const timeout = Number.isFinite(deps.totalTimeoutMs) && deps.totalTimeoutMs > 0
    ? Math.trunc(deps.totalTimeoutMs)
    : clamp(adaptive.totalTimeoutMs, 180000, 60000, 300000);
  const timeoutController = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
  const isTotalTimedOut = () => timeoutController.signal.aborted && !signal?.aborted;
  const signalError = () => (isTotalTimedOut() ? totalTimeoutError(timeout) : aborted());
  const registry = deps.registry ?? createEvidenceRegistry({ ...options, ...adaptive, papers: adaptive.scopePapers ?? adaptive.papers ?? options.scopePapers ?? options.papers });
  const toolbox = deps.toolbox ?? createQaRetrievalToolbox({
    ...adaptive,
    ...trustedContext,
    trustedContext,
    registry,
    signal: combinedSignal,
    scopeMode: adaptive.scopeMode ?? options.qaScopeMode ?? 'current',
    currentDocumentKey: adaptive.currentDocumentKey ?? options.documentKey,
    allowedPaperIds: adaptive.allowedPaperIds ?? options.allowedPaperIds,
    papers: adaptive.scopePapers ?? adaptive.papers ?? options.scopePapers ?? options.papers,
    embedding: adaptive.embedding ?? options.embedding,
    supportsVision: adaptive.supportsVision ?? options.supportsVision,
  });
  const openAiChat = deps.openAiChat ?? utils.openAiChat;
  const readStream = deps.readOpenAiStreamResponse ?? utils.readOpenAiStreamResponse;
  const buildMessages = deps.buildQaMessages ?? buildQaMessages;
  const definitions = deps.tools ?? toolbox.getToolDefinitions?.() ?? getToolDefinitions({ scopeMode: adaptive.scopeMode });
  const messages = [...(deps.messages ?? buildMessages(options))];
  const seen = new Set();
  let budgetBlocked = false;
  const steps = [];
  const roundNotes = [];
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let totalCalls = 0, zeroRounds = 0, round = 0, emittedRoundStart = 0, forceReason = '', fallbackReason;
  let cachedFallbackMessages = null;
  const getFallbackMessages = () => {
    if (!cachedFallbackMessages) {
      cachedFallbackMessages = adaptive.fallbackMessages
        ?? buildMessages({ ...options, adaptiveRetrieval: { ...adaptive, enabled: false } });
    }
    return cachedFallbackMessages;
  };
  const timer = setTimeout(() => timeoutController.abort(), timeout);
  const emit = (payload) => streamEvent(payload);
  function addUsage(data) {
    const u = data?.usage ?? {};
    usage.promptTokens += Number(u.prompt_tokens ?? u.input_tokens ?? u.promptTokens ?? 0) || 0;
    usage.completionTokens += Number(u.completion_tokens ?? u.output_tokens ?? u.completionTokens ?? 0) || 0;
    usage.totalTokens += Number(u.total_tokens ?? u.totalTokens ?? ((u.prompt_tokens ?? u.input_tokens ?? 0) + (u.completion_tokens ?? u.output_tokens ?? 0))) || 0;
  }
  async function modelRound(roundMessages, { plainText = false, fallback = false } = {}) {
    if (combinedSignal.aborted) throw signalError();
    const extra = { stream: true, signal: combinedSignal, timeoutMs: options.timeoutMs ?? 90000, maxRetries: 0 };
    if (!plainText && !fallback) { extra.tools = definitions; extra.toolChoice = 'auto'; }
    const response = await openAiChat(options, roundMessages, extra);
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      if (!fallback && !plainText && round === 1 && utils.shouldDowngradeToolCalling(response.status, text)) {
        markToolCallingUnsupported(options, now());
        return { downgrade: true };
      }
      throw new Error(`HTTP ${response.status}: ${text}`);
    }
    let text = '', sent = '', pending = '', hasTools = false, released = plainText || fallback, flushTimer;
    const flush = (force = false) => {
      if ((!hasTools || force) && pending) {
        sent += pending;
        emit({ kind: 'delta', text: pending });
        pending = '';
      }
      if (!hasTools || force) released = true;
    };
    const detectTool = () => {
      hasTools = true;
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    };
    let data;
    try {
      data = await readStream(response, { apiMode: options.apiMode, idleTimeoutMs: options.timeoutMs ?? 90000, signal: combinedSignal, allowEmpty: true }, {
        onTextDelta(delta) {
          text += delta;
          if (hasTools) { pending += delta; return; }
          if (released) { sent += delta; emit({ kind: 'delta', text: delta }); return; }
          pending += delta;
          if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flush(); }, 160);
          if (pending.length >= 80) { clearTimeout(flushTimer); flushTimer = null; flush(); }
        },
        onThinkingDelta(delta) { options.onThinkingDelta?.(delta); emit({ kind: 'thinking_delta', round, text: delta }); },
        onToolCallDelta: detectTool,
      });
    } finally { if (flushTimer) clearTimeout(flushTimer); }
    addUsage(data);
    const calls = utils.pickToolCalls(data);
    if (calls.length) {
      if (sent) emit({ kind: 'draft_text_to_step', round, text: sent });
      if (text) roundNotes.push({ round, text: text.slice(0, 400) });
    } else if (pending) {
      flush(true);
    }
    return { text, calls, data };
  }
  try {
    if (registry.listCitations().length) emit({ kind: 'citations_snapshot', citations: registry.listCitations() });
    let fallback = isToolCallingUnsupported(options, now());
    while (true) {
      round++;
      if (round > emittedRoundStart) {
        emittedRoundStart = round;
        emit({ kind: 'round_start', round, maxRounds, ...(forceReason ? { phase: 'synthesizing' } : {}) });
      }
      if (fallback) fallbackReason = 'tools-unsupported';
      const roundMessages = fallback ? getFallbackMessages() : messages;
      const result = await modelRound(roundMessages, { plainText: Boolean(forceReason), fallback });
      if (result.downgrade) { fallback = true; round--; continue; }
      if (!result.calls.length || fallback || forceReason) {
        if (!result.text.trim()) throw new Error('模型未返回可用的问答内容。');
        const finalCitations = registry.listCitations();
        const noteCitations = registry.listNoteCitations?.() ?? [];
        const retrievalTrace = { mode: 'adaptive', roundsUsed: round, maxRounds, toolCallCount: totalCalls, totalEvidenceCount: finalCitations.length, totalDurationMs: now() - startedAt, stopReason: fallback ? 'fallback-single' : forceReason || 'sufficient', steps, roundNotes, usage: { ...usage }, ...(fallbackReason ? { fallbackReason } : {}) };
        const output = { answer: result.text, finalCitations, ...(noteCitations.length ? { noteCitations } : {}), retrievalTrace, usage, ...(fallbackReason ? { fallbackReason } : {}) };
        emit({ kind: 'done', finalCitations, ...(noteCitations.length ? { noteCitations } : {}), retrievalTrace, usage, ...(fallbackReason ? { fallbackReason } : {}) });
        return output;
      }
      const message = result.data?.choices?.[0]?.message ?? {};
      messages.push({ role: 'assistant', content: result.text, toolCalls: result.calls, reasoningContent: message.reasoning_content ?? message.reasoningContent, extraContent: message.extra_content ?? message.extraContent, rawReasoningItems: (result.data?.output ?? []).filter((item) => item.type === 'reasoning') });
      const before = registry.listCitations().length;
      const beforeNotes = registry.listNoteCitations?.().length ?? 0;
      let progress = false;
      const results = await Promise.all(result.calls.map(async (call, index) => {
        const start = now();
        const step = { id: call.id, round, tool: call.name, status: 'running', summary: `检索：${call.name}`, argsPreview: { text: JSON.stringify(call.arguments ?? {}).slice(0, 200) }, hitCount: 0, newCitationIds: [], durationMs: 0 };
        steps.push(step); emit({ kind: 'tool_step', step: { ...step } });
        const key = JSON.stringify([call.name, stable(call.arguments)]);
        let output;
        if (index >= 4) output = { error: 'BATCH_LIMIT_EXCEEDED', message: '每轮最多执行四个工具。' };
        else if (seen.has(key)) { output = { duplicate_call: true, message: '相同调用已执行，请更换查询或总结。' }; step.status = 'duplicate'; }
        else if (totalCalls >= maxToolCalls) output = { error: 'TOOL_CALL_LIMIT_EXCEEDED', message: '工具调用预算已用尽。' };
        else {
          seen.add(key); totalCalls++;
          try { output = await toolbox.execute(call.name, call.arguments ?? {}, { signal: combinedSignal }); }
          catch (error) {
            if (isTotalTimedOut()) throw totalTimeoutError(timeout);
            if (combinedSignal.aborted || error?.name === 'AbortError') throw error;
            output = { error: 'TOOL_FAILED', message: String(error?.message ?? error) };
          }
          if (output?.error === 'EVIDENCE_BUDGET_EXCEEDED' || (output?.truncated && registry.getBudget().remainingEvidenceTokens <= 32)) budgetBlocked = true;
          if (!output?.error) {
            const isEvidenceTool = [
              'search_evidence',
              'read_paper_pages',
              'expand_chunk_context',
              'read_paper_figure',
              'search_notes_and_annotations',
            ].includes(call.name);
            if (!isEvidenceTool || output?.imageAttached === true) {
              progress = true;
            }
          }
        }
        const evidence = Array.isArray(output?.evidence) ? output.evidence : [];
        step.hitCount = Array.isArray(output?.evidence)
          ? evidence.length
          : Array.isArray(output?.neighbors)
            ? output.neighbors.length
            : Array.isArray(output?.sections)
              ? output.sections.length
              : Array.isArray(output?.references)
                ? output.references.length
                : Array.isArray(output?.papers)
                  ? output.papers.length
                  : 0;
        step.newCitationIds = evidence.filter((e) => !e.alreadySeen && e.citationId).map((e) => e.citationId);
        step.durationMs = now() - start;
        if (step.status !== 'duplicate') step.status = output?.error ? 'error' : 'done';
        if (output?.error) step.error = output.error;
        step.summary = `${call.name}：${step.status === 'done' ? `完成（${step.hitCount} 条）` : step.status === 'duplicate' ? '重复调用' : '失败'}`;
        emit({ kind: 'tool_step', step: { ...step } });
        return { role: 'tool', toolCallId: call.id, content: JSON.stringify(output ?? {}) };
      }));
      messages.push(...results);
      const pendingImages = toolbox.drainPendingImages?.() ?? [];
      if (pendingImages.length > 0) {
        const labels = pendingImages.map((img) => `${img.paperId}/${img.blockId}`).join(', ');
        messages.push({
          role: 'user',
          content: `以下是 read_paper_figure 附带的图表图像（${labels}），请结合图注与已有 [Sn] 证据进行分析。`,
          attachments: pendingImages.map((img) => ({ kind: 'image', dataUrl: img.dataUrl })),
        });
      }
      const newCount = (registry.listCitations().length - before)
        + ((registry.listNoteCitations?.().length ?? 0) - beforeNotes);
      emit({ kind: 'citations_snapshot', citations: registry.listCitations(), noteCitations: registry.listNoteCitations?.() ?? [] });
      zeroRounds = newCount === 0 && !progress ? zeroRounds + 1 : 0;
      if (budgetBlocked || registry.getBudget().remainingEvidenceTokens <= 0) forceReason = 'evidence-budget';
      else if (totalCalls >= maxToolCalls) forceReason = 'max-tool-calls';
      else if (zeroRounds >= 2) forceReason = 'no-new-evidence';
      else if (round >= maxRounds - 1) forceReason = 'max-rounds';
      if (forceReason) messages.push({ role: 'user', content: '请停止调用工具，基于已有 [Sn] 证据直接总结，并诚实说明缺失的信息。' });
    }
  } catch (error) {
    if (isTotalTimedOut()) throw totalTimeoutError(timeout);
    throw error;
  } finally {
    clearTimeout(timer);
    try { await toolbox.close?.(); } catch {}
  }
}
module.exports = { runAdaptiveQaLoop, pickAdaptiveRequestOptions, clearToolCapabilityCache, isToolCallingUnsupported, endpointKey, TOOL_CAPABILITY_CACHE_TTL_MS };
