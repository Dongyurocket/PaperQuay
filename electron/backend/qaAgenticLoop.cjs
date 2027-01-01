'use strict';

const {
  createEvidenceRegistry,
  resolveEvidenceBudget,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  LONG_DOC_MIN_CONTEXT_WINDOW,
} = require('./qaEvidenceRegistry.cjs');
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
  'includeLongDocTools',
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
  'isLongDocument',
  'pageCount',
  'docType',
  'structureConfidence',
  'outlinePreferred',
  'rewrittenQuery',
  'selectedNodeIds',
  'selectedSectionPathPrefix',
  'lockedSectionTitle',
  'lockedSectionContent',
  'lockedSectionPrefix',
]);

const ZH_COREFERENCE_RE =
  /(?:这[个些种篇段表图公式方法模型结果项类]|那[个些种篇段表图公式方法模型结果项类]|它[们]?|其[中他余]|上面|上述|前面|前述|刚才|后者|前者|两者|二者|相比|对比|区别|差异|优缺点|局限|缺点|优势|为什么[会是呢]?|怎么[做实现算推导]?|还有吗|具体[呢是指]?|展开|举例|进一步|再说说|呢\??$|吗\??$)/;
const EN_COREFERENCE_RE =
  /\b(?:it|its|they|them|their|this|that|these|those|above|previous|former|latter|both|same|such|compare\s+them|elaborate|more\s+details?|what\s+about|how\s+about|why\s+so|why\s+does\s+it|how\s+does\s+it)\b/i;
const AMBIGUOUS_PRONOUN_RE =
  /(?:这[个些种篇段]|那[个些种篇段]|它[们]?|其[中他余]|上面|上述|前面|前述|刚才|后者|前者|两者|二者)|\b(?:it|its|they|them|their|this|that|these|those|above|previous|former|latter|both|same|such)\b/i;
const EXPLICIT_STRUCTURE_OR_FORMULA_RE =
  /(?:(?:eq(?:uation|s)?\.?|式|公式)\s*[（(]?\s*[A-Za-z]?\d+(?:[.-]\d+)*\s*[)）]?|(?:fig(?:ure)?\.?|table|tab\.?|section|sec\.?|chapter|chap\.?|page|p\.)\s*[A-Za-z]?\d+(?:[.-]\d+)*|(?:第\s*[0-9一二三四五六七八九十百]+\s*[章节节页图表格]|[图表]\s*[A-Za-z]?\d+(?:[.-]\d+)*)|@(?:page|chapter|section)\b)/i;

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
 * Compute dynamic round, tool-call, and evidence token budgets for adaptive QA.
 * - Unconfigured `contextWindow` falls back to 64,000 so long-document trimming stays active.
 * - Long documents (`isLongDocument` or `pageCount >= 50`) with effective `contextWindow >= 64,000`:
 *   default `maxRounds = 5` (up to 6), `maxToolCalls` scales with `maxRounds * 3` (up to 18),
 *   and `maxEvidenceTokens` caps strictly at 32,000 against Context Rot.
 * - Short papers preserve existing defaults (`maxRounds = 4`, `maxToolCalls = 10` up to 16,
 *   `maxEvidenceTokens <= 16,000`).
 * @param {Record<string, any>} [adaptive]
 * @param {Record<string, any>} [options]
 */
function resolveAdaptiveLoopBudgets(adaptive = {}, options = {}) {
  const rawContextWindow = Number.isFinite(adaptive.contextWindow) && adaptive.contextWindow > 0
    ? Math.trunc(adaptive.contextWindow)
    : (Number.isFinite(options.contextWindow) && options.contextWindow > 0 ? Math.trunc(options.contextWindow) : null);
  const effectiveContextWindow = rawContextWindow ?? DEFAULT_CONTEXT_WINDOW_FALLBACK;
  const rawPageCount = adaptive.pageCount ?? options.pageCount;
  const pageCount = Number.isFinite(Number(rawPageCount)) && Number(rawPageCount) > 0
    ? Math.trunc(Number(rawPageCount))
    : null;
  const isLongDocument = adaptive.isLongDocument === true
    || options.isLongDocument === true
    || (pageCount !== null && pageCount >= 50);
  const outlinePreferred = adaptive.outlinePreferred === true
    || options.outlinePreferred === true
    || isLongDocument
    || (pageCount !== null && pageCount >= 25);
  const useLongDocBudget = isLongDocument && effectiveContextWindow >= LONG_DOC_MIN_CONTEXT_WINDOW;

  const maxRounds = useLongDocBudget
    ? clamp(adaptive.maxRounds, 5, 2, 6)
    : clamp(adaptive.maxRounds, 4, 2, 6);
  const maxToolCallsCap = useLongDocBudget
    ? Math.min(18, maxRounds * 3)
    : Math.min(16, maxRounds * 3);
  const defaultToolCalls = useLongDocBudget ? maxToolCallsCap : 10;
  const maxToolCalls = clamp(adaptive.maxToolCalls, defaultToolCalls, 1, maxToolCallsCap);

  const evidenceBudget = resolveEvidenceBudget({
    ...options,
    ...adaptive,
    contextWindow: effectiveContextWindow,
    isLongDocument,
    pageCount,
  });

  return {
    effectiveContextWindow,
    usedFallbackContextWindow: rawContextWindow === null,
    pageCount,
    isLongDocument,
    outlinePreferred,
    useLongDocBudget,
    maxRounds,
    maxToolCalls,
    maxEvidenceTokens: evidenceBudget.maxEvidenceTokens,
  };
}

/**
 * Determine whether a multi-turn follow-up in `adaptive` mode needs coreference
 * rewriting before retrieval. Explicitly skips bare formula/figure/table/section
 * queries that do not contain unresolved pronouns.
 * @param {string} question
 * @param {Array<{ role?: string; content?: string }>} [historyMessages]
 * @returns {boolean}
 */
function shouldRewriteAdaptiveFollowUpQuery(question, historyMessages = []) {
  const trimmed = typeof question === 'string' ? question.replace(/\s+/g, ' ').trim() : '';
  if (!trimmed) return false;
  const usableHistory = (Array.isArray(historyMessages) ? historyMessages : []).filter(
    (msg) => (msg?.role === 'user' || msg?.role === 'assistant') && typeof msg.content === 'string' && msg.content.trim().length > 0,
  );
  if (usableHistory.length < 2) return false;

  const hasAmbiguousPronoun = AMBIGUOUS_PRONOUN_RE.test(trimmed);
  if (EXPLICIT_STRUCTURE_OR_FORMULA_RE.test(trimmed) && !hasAmbiguousPronoun) {
    return false;
  }
  if (trimmed.length < 24) return true;
  if (trimmed.length > 120) return false;
  return ZH_COREFERENCE_RE.test(trimmed) || EN_COREFERENCE_RE.test(trimmed);
}

/**
 * Format sorted citation IDs (e.g. ['S1','S2','S3','S4'] -> 'S1..S4').
 * @param {string[]} ids
 * @returns {string}
 */
function formatCompactCitationIds(ids) {
  if (ids.length <= 2) return ids.join(', ');
  const parsed = ids.map((id) => {
    const match = /^([A-Za-z]+)(\d+)$/.exec(id);
    return match ? { prefix: match[1], num: Number(match[2]), raw: id } : null;
  });
  if (parsed.every(Boolean)) {
    const first = /** @type {{ prefix: string; num: number; raw: string }} */ (parsed[0]);
    const samePrefix = parsed.every((item) => item && item.prefix === first.prefix);
    if (samePrefix) {
      const nums = parsed.map((item) => /** @type {{ num: number }} */ (item).num).sort((a, b) => a - b);
      let contiguous = true;
      for (let i = 1; i < nums.length; i += 1) {
        if (nums[i] !== nums[i - 1] + 1) {
          contiguous = false;
          break;
        }
      }
      if (contiguous) {
        return `${first.prefix}${nums[0]}..${first.prefix}${nums[nums.length - 1]}`;
      }
    }
  }
  return ids.join(', ');
}

/**
 * Format sorted 1-based page numbers (e.g. [12, 13, 15] -> 'pp. 12–15', [7] -> 'p. 7').
 * @param {number[]} pages
 * @returns {string}
 */
function formatCompactPageRange(pages) {
  if (pages.length === 0) return '';
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  if (sorted.length === 1) return `p. ${sorted[0]}`;
  return `pp. ${sorted[0]}–${sorted[sorted.length - 1]}`;
}

/**
 * Pure helper: fold stale `role: 'tool'` messages (`roundIndex <= currentRound - keepRecentRounds`)
 * whose retrieved passages are already registered in `EvidenceRegistry`, keeping the latest
 * `keepRecentRounds` (default 2) verbatim. Never mutates input messages.
 * @param {Array<Record<string, any>>} messages
 * @param {number} currentRound
 * @param {{ keepRecentRounds?: number; registry?: { getByCitationId?: (id: string) => any; getNoteByCitationId?: (id: string) => any } | null }} [options]
 * @returns {Array<Record<string, any>>}
 */
function foldStaleToolMessages(messages, currentRound, options = {}) {
  const input = Array.isArray(messages) ? messages : [];
  const keepRecentRounds = Number.isInteger(options.keepRecentRounds) && options.keepRecentRounds >= 1
    ? options.keepRecentRounds
    : 2;
  const registry = options.registry ?? null;
  const foldThreshold = Number.isFinite(currentRound) ? Math.trunc(currentRound) - keepRecentRounds : 0;

  let inferredRound = 0;
  return input.map((msg) => {
    if (!msg || typeof msg !== 'object') return msg;
    const hasToolCalls = msg.role === 'assistant'
      && ((Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0)
        || (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0));
    if (hasToolCalls) {
      inferredRound += 1;
      return msg;
    }
    if (msg.role !== 'tool') return msg;

    const msgRound = Number.isInteger(msg.round) && msg.round > 0
      ? msg.round
      : (Number.isInteger(msg._round) && msg._round > 0 ? msg._round : inferredRound);

    const { _round: _stripInternalRound, ...cleanMsg } = msg;
    if (foldThreshold < 1 || msgRound <= 0 || msgRound > foldThreshold) {
      return cleanMsg;
    }

    if (typeof cleanMsg.content !== 'string' || !cleanMsg.content.trim().startsWith('{')) {
      return cleanMsg;
    }
    let parsed;
    try {
      parsed = JSON.parse(cleanMsg.content);
    } catch {
      return cleanMsg;
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.evidence) || parsed.evidence.length === 0) {
      return cleanMsg;
    }

    /** @type {string[]} */
    const registeredIds = [];
    const seenIds = new Set();
    /** @type {number[]} */
    const pages = [];
    let hasVerbosePassage = false;

    for (const item of parsed.evidence) {
      const citationId = typeof item?.citationId === 'string' ? item.citationId.trim() : '';
      if (!citationId) continue;
      const isKnownInRegistry = !registry
        || Boolean(registry.getByCitationId?.(citationId) || registry.getNoteByCitationId?.(citationId));
      if (!isKnownInRegistry) continue;
      if (!seenIds.has(citationId)) {
        seenIds.add(citationId);
        registeredIds.push(citationId);
      }
      if (Number.isInteger(item?.pageNumber) && item.pageNumber >= 1) {
        pages.push(item.pageNumber);
      } else if (Number.isInteger(item?.pageIndex) && item.pageIndex >= 0) {
        pages.push(item.pageIndex + 1);
      }
      if (typeof item?.text === 'string' && item.text.length > 0) {
        hasVerbosePassage = true;
      }
    }

    if (registeredIds.length === 0 || (!hasVerbosePassage && cleanMsg.content.length <= 160)) {
      return cleanMsg;
    }

    const idSummary = formatCompactCitationIds(registeredIds);
    const pageSummary = formatCompactPageRange(pages);
    const foldedContent = `[Folded round ${msgRound} tool result: registered ${idSummary}${pageSummary ? ` on ${pageSummary}` : ''}; full text remains indexed in EvidenceRegistry]`;
    return {
      ...cleanMsg,
      content: foldedContent,
    };
  });
}

function extractQuestionAndHistory(rawMessages) {
  const list = Array.isArray(rawMessages) ? rawMessages : [];
  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role === 'user' && typeof list[i]?.content === 'string' && list[i].content.trim()) {
      lastUserIdx = i;
      break;
    }
  }
  if (lastUserIdx < 0) return { question: '', history: [] };
  return {
    question: list[lastUserIdx].content.trim(),
    history: list.slice(0, lastUserIdx).filter((m) => m?.role === 'user' || m?.role === 'assistant'),
  };
}

/**
 * @param {{ options?: any, context?: any, streamEvent?: (payload: any) => void, signal?: AbortSignal, deps?: any }} params
 */
async function runAdaptiveQaLoop({ options = {}, context = {}, streamEvent = () => {}, signal, deps = {} }) {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const adaptive = pickAdaptiveRequestOptions(options.adaptiveRetrieval);
  const trustedContext = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const budgets = resolveAdaptiveLoopBudgets(adaptive, options);
  const {
    maxRounds,
    maxToolCalls,
    isLongDocument,
    outlinePreferred,
    pageCount,
    effectiveContextWindow,
    maxEvidenceTokens,
  } = budgets;
  const isOutlineGuidedDoc = isLongDocument || outlinePreferred || (pageCount !== null && pageCount >= 25);
  const timeout = Number.isFinite(deps.totalTimeoutMs) && deps.totalTimeoutMs > 0
    ? Math.trunc(deps.totalTimeoutMs)
    : clamp(adaptive.totalTimeoutMs, 180000, 60000, 300000);
  const timeoutController = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
  const isTotalTimedOut = () => timeoutController.signal.aborted && !signal?.aborted;
  const signalError = () => (isTotalTimedOut() ? totalTimeoutError(timeout) : aborted());
  const registry = deps.registry ?? createEvidenceRegistry({
    ...options,
    ...adaptive,
    contextWindow: effectiveContextWindow,
    isLongDocument,
    pageCount,
    maxEvidenceTokens,
    papers: adaptive.scopePapers ?? adaptive.papers ?? options.scopePapers ?? options.papers,
  });
  const toolbox = deps.toolbox ?? createQaRetrievalToolbox({
    ...adaptive,
    ...trustedContext,
    trustedContext,
    registry,
    signal: combinedSignal,
    isLongDocument,
    outlinePreferred,
    pageCount,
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
  const definitions = deps.tools ?? toolbox.getToolDefinitions?.() ?? getToolDefinitions({
    scopeMode: adaptive.scopeMode,
    includeLongDocTools: adaptive.includeLongDocTools,
    isLongDocument,
    outlinePreferred,
    pageCount,
  });
  const messages = [...(deps.messages ?? buildMessages(options))];
  const seen = new Set();
  let budgetBlocked = false;
  const steps = [];
  const roundNotes = [];
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let totalCalls = 0, zeroRounds = 0, round = 0, emittedRoundStart = 0, forceReason = '', fallbackReason;
  let outlineCalled = false;
  let outlineNudgeInjected = false;
  /** @type {string | null} */
  let resolvedRewrittenQuery = null;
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
    } else if (!text) {
      const fallbackText = typeof utils.pickChatText === 'function' ? utils.pickChatText(data) : '';
      if (fallbackText) {
        text = fallbackText;
        sent += fallbackText;
        emit({ kind: 'delta', text: fallbackText });
      }
    }
    return { text, calls, data };
  }
  try {
    // Adaptive multi-turn coreference resolution before Round 1.
    const { question: rawQuestion, history: priorHistory } = extractQuestionAndHistory(options.messages);
    const preRewritten = typeof adaptive.rewrittenQuery === 'string' ? adaptive.rewrittenQuery.trim() : '';
    if (preRewritten && preRewritten !== rawQuestion) {
      resolvedRewrittenQuery = preRewritten;
    } else if (typeof deps.rewriteQuery === 'function' && shouldRewriteAdaptiveFollowUpQuery(rawQuestion, priorHistory)) {
      try {
        const candidate = await deps.rewriteQuery({
          question: rawQuestion,
          recentTurns: priorHistory.slice(-4),
          paperTitle: typeof options.title === 'string' ? options.title : '',
          signal: combinedSignal,
        });
        const cleaned = typeof candidate === 'string' ? candidate.replace(/\s+/g, ' ').trim() : '';
        if (cleaned && cleaned !== rawQuestion) {
          resolvedRewrittenQuery = cleaned;
        }
      } catch (error) {
        if (isTotalTimedOut()) throw totalTimeoutError(timeout);
        if (combinedSignal.aborted || error?.name === 'AbortError') throw error;
      }
    }
    if (resolvedRewrittenQuery) {
      const insertAt = messages.length > 0 && messages[0]?.role === 'system' ? 1 : 0;
      messages.splice(insertAt, 0, {
        role: 'system',
        content: `多轮指代消解参考（Resolved standalone retrieval query）：${resolvedRewrittenQuery}。调用 search_evidence 等检索工具时请优先使用该完整表述。`,
      });
    }

    const initialCitations = registry.listCitations();
    const initialNoteCitations = registry.listNoteCitations?.() ?? [];
    if (initialCitations.length || initialNoteCitations.length) {
      emit({
        kind: 'citations_snapshot',
        citations: initialCitations,
        ...(initialNoteCitations.length ? { noteCitations: initialNoteCitations } : {}),
      });
    }
    let fallback = isToolCallingUnsupported(options, now());
    while (true) {
      round++;
      if (round > emittedRoundStart) {
        emittedRoundStart = round;
        emit({ kind: 'round_start', round, maxRounds, ...(forceReason ? { phase: 'synthesizing' } : {}) });
      }
      if (fallback) fallbackReason = 'tools-unsupported';
      const completedToolRounds = Math.max(0, round - 1);
      const roundMessages = fallback
        ? getFallbackMessages()
        : foldStaleToolMessages(messages, completedToolRounds, { registry });
      const result = await modelRound(roundMessages, { plainText: Boolean(forceReason), fallback });
      if (result.downgrade) { fallback = true; round--; continue; }
      if (!result.calls.length || fallback || forceReason) {
        if (!result.text.trim()) throw new Error('模型未返回可用的问答内容。');
        const finalCitations = registry.listCitations();
        const noteCitations = registry.listNoteCitations?.() ?? [];
        const retrievalTrace = {
          mode: 'adaptive',
          roundsUsed: round,
          maxRounds,
          toolCallCount: totalCalls,
          totalEvidenceCount: finalCitations.length,
          totalDurationMs: now() - startedAt,
          stopReason: fallback ? 'fallback-single' : forceReason || 'sufficient',
          steps,
          roundNotes,
          usage: { ...usage },
          ...(fallbackReason ? { fallbackReason } : {}),
          ...(resolvedRewrittenQuery ? { rewrittenQuery: resolvedRewrittenQuery } : {}),
          ...(outlineNudgeInjected ? { outlineNudgeInjected: true } : {}),
        };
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
            if (call.name === 'get_paper_outline') {
              outlineCalled = true;
            }
            const isEvidenceTool = [
              'search_evidence',
              'read_paper_pages',
              'read_section',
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
          : Array.isArray(output?.items)
            ? output.items.length
            : Array.isArray(output?.nodes)
              ? output.nodes.length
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
        return { role: 'tool', toolCallId: call.id, content: JSON.stringify(output ?? {}), _round: round };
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
      else if (zeroRounds >= 2) {
        if (isOutlineGuidedDoc && !outlineCalled && !outlineNudgeInjected && round < maxRounds - 1) {
          outlineNudgeInjected = true;
          zeroRounds = 0;
          messages.push({
            role: 'system',
            content: '连续两轮未获得新增证据，且尚未查阅文档目录结构。请先调用 get_paper_outline（建议从 maxDepth: 2 开始分页浏览）或 list_paper_figures_and_tables 定位相关章节与图表，再按 nodeId/页码范围调用 search_evidence 或 read_section。',
          });
        } else {
          forceReason = 'no-new-evidence';
        }
      }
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
module.exports = {
  runAdaptiveQaLoop,
  pickAdaptiveRequestOptions,
  resolveAdaptiveLoopBudgets,
  foldStaleToolMessages,
  shouldRewriteAdaptiveFollowUpQuery,
  clearToolCapabilityCache,
  isToolCallingUnsupported,
  endpointKey,
  TOOL_CAPABILITY_CACHE_TTL_MS,
  ADAPTIVE_REQUEST_OPTION_KEYS,
};
