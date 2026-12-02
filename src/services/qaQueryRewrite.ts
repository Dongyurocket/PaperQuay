import { invoke } from '../platform/electron/core.ts';
import type { OpenAICompatibleApiMode } from '../types/reader.ts';

export interface QaQueryRewriteMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface QaQueryRewriteLlmOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  apiMode?: OpenAICompatibleApiMode;
  paperTitle?: string;
}

export interface QaQueryRewriteResult {
  query: string;
  rewritten: boolean;
}

export const QA_QUERY_REWRITE_TIMEOUT_MS = 4_000;
export const QA_QUERY_REWRITE_MAX_OUTPUT_TOKENS = 120;
const SHORT_FOLLOWUP_MAX_CHARS = 24;
const SELF_CONTAINED_LONG_CHARS = 120;
const MAX_REWRITTEN_QUERY_CHARS = 300;
const MAX_SUMMARY_USER_CHARS = 200;
const MAX_SUMMARY_ASSISTANT_CHARS = 360;

const ZH_COREFERENCE_OR_ELLIPSIS_RE =
  /(?:这[个些种篇段表图公式方法模型结果项类]|那[个些种篇段表图公式方法模型结果项类]|它[们]?|其[中他余]|上面|上述|前面|前述|刚才|后者|前者|两者|二者|相比|对比|区别|差异|优缺点|局限|缺点|优势|为什么[会是呢]?|怎么[做实现算推导]?|还有吗|具体[呢是指]?|展开|举例|进一步|再说说|呢\??$|吗\??$)/;

const EN_COREFERENCE_OR_ELLIPSIS_RE =
  /\b(?:it|its|they|them|their|this|that|these|those|above|previous|former|latter|both|same|such|compare\s+them|elaborate|more\s+details?|what\s+about|how\s+about|why\s+so|why\s+does\s+it|how\s+does\s+it)\b/i;

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function truncateMiddleOrEnd(value: string, maxChars: number): string {
  const cleaned = normalizeSpaces(value);
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * 决策 D3 条件触发器：
 * - 历史消息至少 2 条（至少已有 1 轮完整问答）；
 * - 当前问题较短（< 24 字符）或命中中英文指代/省略/比较词模式。
 */
export function shouldRewriteQaQuery(
  question: string,
  history: ReadonlyArray<QaQueryRewriteMessage>,
): boolean {
  const trimmed = normalizeSpaces(question);
  if (!trimmed) {
    return false;
  }

  const usableHistory = (Array.isArray(history) ? history : []).filter(
    (msg) => (msg.role === 'user' || msg.role === 'assistant') && normalizeSpaces(msg.content).length > 0,
  );
  if (usableHistory.length < 2) {
    return false;
  }

  if (trimmed.length < SHORT_FOLLOWUP_MAX_CHARS) {
    return true;
  }

  if (trimmed.length > SELF_CONTAINED_LONG_CHARS) {
    return false;
  }

  return ZH_COREFERENCE_OR_ELLIPSIS_RE.test(trimmed) || EN_COREFERENCE_OR_ELLIPSIS_RE.test(trimmed);
}

/** 抽取最近 N 轮（默认 2 轮，最多 4 条消息）问答摘要用于轻量改写。 */
export function buildRecentTurnSummary(
  history: ReadonlyArray<QaQueryRewriteMessage>,
  maxTurns = 2,
): QaQueryRewriteMessage[] {
  const maxMessages = Math.max(2, Math.floor(maxTurns) * 2);
  const valid = (Array.isArray(history) ? history : []).filter(
    (msg) => (msg.role === 'user' || msg.role === 'assistant') && normalizeSpaces(msg.content).length > 0,
  );

  return valid.slice(-maxMessages).map((msg) => ({
    role: msg.role,
    content: truncateMiddleOrEnd(
      msg.content.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, ' '),
      msg.role === 'user' ? MAX_SUMMARY_USER_CHARS : MAX_SUMMARY_ASSISTANT_CHARS,
    ),
  }));
}

/** 清洗改写输出：移除思考标签、引号或前缀标签，异常时安全回退原问句。 */
export function cleanRewrittenQuery(raw: string, fallbackQuestion: string): string {
  const fallback = normalizeSpaces(fallbackQuestion);
  if (typeof raw !== 'string') {
    return fallback;
  }

  let cleaned = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, '')
    .trim();

  // 取第一行非空内容，防止模型附带解释。
  const firstLine = cleaned.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  cleaned = firstLine
    .replace(/^(?:改写后的?检索词|检索词|独立检索问句|rewritten\s+query|search\s+query|query)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
    .trim();

  if (!cleaned || cleaned.length > MAX_REWRITTEN_QUERY_CHARS) {
    return fallback;
  }

  return cleaned;
}

export async function rewriteQaQueryIfNeeded(input: {
  question: string;
  history: ReadonlyArray<QaQueryRewriteMessage>;
  enabled?: boolean;
  llmOptions?: QaQueryRewriteLlmOptions | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  invokeRewrite?: (payload: {
    baseUrl: string;
    apiKey: string;
    model: string;
    apiMode?: OpenAICompatibleApiMode;
    paperTitle?: string;
    question: string;
    recentTurns: QaQueryRewriteMessage[];
    temperature: number;
    maxOutputTokens: number;
    timeoutMs: number;
  }) => Promise<string>;
}): Promise<QaQueryRewriteResult> {
  const original = normalizeSpaces(input.question);
  if (!original || input.enabled === false) {
    return { query: original, rewritten: false };
  }

  if (!shouldRewriteQaQuery(original, input.history)) {
    return { query: original, rewritten: false };
  }

  const llm = input.llmOptions;
  if (!llm || !llm.baseUrl?.trim() || !llm.model?.trim()) {
    return { query: original, rewritten: false };
  }

  if (input.signal?.aborted) {
    return { query: original, rewritten: false };
  }

  const recentTurns = buildRecentTurnSummary(input.history, 2);
  if (recentTurns.length < 2) {
    return { query: original, rewritten: false };
  }

  const timeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.trunc(input.timeoutMs)
      : QA_QUERY_REWRITE_TIMEOUT_MS;

  const payload = {
    baseUrl: llm.baseUrl,
    apiKey: llm.apiKey?.trim() ?? '',
    model: llm.model,
    apiMode: llm.apiMode,
    paperTitle: llm.paperTitle,
    question: original,
    recentTurns,
    temperature: 0,
    maxOutputTokens: QA_QUERY_REWRITE_MAX_OUTPUT_TOKENS,
    timeoutMs,
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let onAbort: (() => void) | null = null;

  try {
    const callPromise = input.invokeRewrite
      ? input.invokeRewrite(payload)
      : invoke<string>('qa_rewrite_query_openai_compatible', { options: payload });

    const guards: Array<Promise<never>> = [
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Query rewrite timeout')), timeoutMs);
      }),
    ];
    if (input.signal) {
      guards.push(
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new Error('Query rewrite aborted'));
          input.signal?.addEventListener('abort', onAbort, { once: true });
        }),
      );
    }

    const raw = await Promise.race([callPromise, ...guards]);
    const cleaned = cleanRewrittenQuery(raw, original);
    const rewritten = cleaned.length > 0 && cleaned !== original;
    return { query: rewritten ? cleaned : original, rewritten };
  } catch {
    // 4 秒超时或任意错误静默回退原问句，绝不阻塞或中断主检索链路。
    return { query: original, rewritten: false };
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) input.signal?.removeEventListener('abort', onAbort);
  }
}
