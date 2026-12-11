'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');
const { estimateTextTokens, trimTextToTokenBudget } = require('./tokenBudget.cjs');

const DEFAULT_QA_EXCERPT_MAX_TOKENS = 4_000;

function extractTailWithinTokenBudget(source, maxTokens) {
  if (!source || maxTokens <= 0) return '';
  // Slice a bounded forward window at the end of source (no O(N) whole-string reversal).
  const maxWindowChars = Math.min(source.length, Math.max(256, maxTokens * 5 + 256));
  const windowText = source.slice(source.length - maxWindowChars);
  let low = 0;
  let high = windowText.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (estimateTextTokens(windowText.slice(mid)) <= maxTokens) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  let start = low;
  if (start > 0 && start < windowText.length) {
    const snapWindowEnd = Math.min(windowText.length, start + 160);
    const newline = windowText.indexOf('\n', start);
    if (newline >= 0 && newline < snapWindowEnd) {
      start = newline + 1;
    } else {
      const space = windowText.indexOf(' ', start);
      if (space >= 0 && space < snapWindowEnd) {
        start = space + 1;
      }
    }
  }
  return windowText.slice(start).trimStart();
}

function budgetQaExcerptText(excerptText, maxTokens = DEFAULT_QA_EXCERPT_MAX_TOKENS) {
  const normalized = cleanString(excerptText);
  if (!normalized) return '';
  const limit = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
    ? Math.trunc(Number(maxTokens))
    : DEFAULT_QA_EXCERPT_MAX_TOKENS;
  if (estimateTextTokens(normalized) <= limit) return normalized;

  const notice = '\n\n[... Selected excerpt truncated to fit context budget; use retrieval tools or page reader to inspect the full passage ...]\n\n';
  const noticeTokens = estimateTextTokens(notice);
  const available = Math.max(64, limit - noticeTokens);
  const headBudget = Math.max(32, Math.floor(available * 0.65));
  const tailBudget = Math.max(0, available - headBudget);
  const head = trimTextToTokenBudget(normalized, headBudget) || normalized.slice(0, 200).trimEnd();
  const tail = tailBudget > 32 ? extractTailWithinTokenBudget(normalized, tailBudget) : '';
  return tail ? `${head}${notice}${tail}` : `${head}${notice.trimEnd()}`;
}
const { appendAdditionalInstructions } = require('./jsonHelpers.cjs');

const QA_PROMPT_VERSION = PROMPT_VERSIONS.qa;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveResponseLanguage(options = {}) {
  const lang = cleanString(options.responseLanguage);
  if (!lang) return 'Simplified Chinese';
  if (/^chinese$/i.test(lang) || /^zh(?:-cn)?$/i.test(lang)) return 'Simplified Chinese';
  return lang;
}

function buildCoreResearchQaRules(responseLanguage) {
  const missingPhrase = /chinese/i.test(responseLanguage)
    ? '当前检索片段未提及'
    : 'Not mentioned in the retrieved context';

  return [
    'You are PaperQuay\'s scholarly research reading assistant.',
    `Answer in ${responseLanguage}.`,
    '',
    'Strict evidence boundaries (NON-NEGOTIABLE):',
    `- Ground every factual statement strictly in the provided Context (and attached images/files if any). If the requested fact, metric, baseline, dataset, parameter, or equation is absent or incomplete in the context, state explicitly "${missingPhrase}" — NEVER fabricate numbers, baselines, citations, or formulas from memory.`,
    '- Distinguish clearly between authors\' claims/hypotheses and empirical/quantitative evidence reported in experiments or derivations.',
    '- Prioritize concrete details when available: quantitative metrics, datasets, baselines, ablation settings, sample sizes, equation symbols/definitions, and figure/table numbers.',
    '- Carefully inspect all math blocks ($$...$$, $...$, or \\tag{n}) and reference entries in the provided context; quote or explain equations directly when present, and distinguish clearly between missing equations and missing bibliography details.',
    '',
    'Evidence citation rules:',
    '- When the context contains numbered sources ("# Source [S1]", "# Source [S2]", ...), cite supporting evidence inline or at the end of claims/paragraphs using exact brackets like [S1] or [S2].',
    '- Use ONLY source identifiers that exist in the context (e.g. [S1], [S2]). Never use [S...] markers for ungrounded statements and never guess a source number.',
    '- Do not confuse the paper\'s own bibliography numbers (like [1], [12] inside the excerpt) with PaperQuay\'s evidence markers [S1], [S2].',
    '- In multi-paper scopes, explicitly name or attribute which paper supports each point alongside its [Sn] marker.',
  ].join('\n');
}

function buildAdaptiveQaRules(responseLanguage) {
  return [
    'Adaptive retrieval rules:',
    '- Assess whether Round-0 context and seeds suffice; if so answer directly without calling tools.',
    '- Run independent queries in parallel; alternate Chinese and English terminology and symbols, using mode: "keyword" for exact terms.',
    '- Consult the outline before locating sections; read_paper_pages covers 1–3 pages, or use expand_chunk_context with an existing Sn.',
    '- Never repeat identical tool calls. If evidence remains missing, stop and acknowledge the gap.',
    '- Use only actual seed or tool evidence identifiers [S1], [S2]; never invent them or confuse them with bibliography references [1].',
    '- Omit filler introductions on tool-calling rounds. In HTML visual mode output renderable HTML only in the final answer.',
    `- Answer in ${responseLanguage}.`,
  ].join('\n');
}

function buildMarkdownQaPrompt(options = {}) {
  const responseLanguage = resolveResponseLanguage(options);
  const core = [
    buildCoreResearchQaRules(responseLanguage),
    ...(options?.adaptiveRetrieval?.enabled === true ? ['', buildAdaptiveQaRules(responseLanguage)] : []),
    '',
    'Formatting & clarity:',
    '- Lead with the direct conclusion, then present mechanism, evidence, and limitations concisely.',
    '- Use ## headings when an answer has multiple parts; use Markdown tables for comparisons.',
    '- Use $...$ for inline math and $$...$$ for display equations.',
    '- Return only the final answer; never leak meta-talk or <think> tags.',
  ].join('\n');

  return appendAdditionalInstructions(core, options.additionalInstructions);
}

function buildHtmlVisualQaPrompt(options = {}) {
  const responseLanguage = resolveResponseLanguage(options);
  const core = [
    buildCoreResearchQaRules(responseLanguage),
    ...(options?.adaptiveRetrieval?.enabled === true ? ['', buildAdaptiveQaRules(responseLanguage)] : []),
    '',
    'Response quality:',
    '- Be clear, vivid, and well-structured; lead with the core conclusion, then explain mechanism, evidence, and implications.',
    '- Use concrete academic language; avoid vague praise, filler, and repeated restatement.',
    '- Define important technical terms briefly when they may block understanding.',
    '- Cite evidence with exact [S1], [S2] markers inside the HTML text as well; PaperQuay automatically turns [S1] inside the visual card into clickable citation badges.',
    '',
    'When to visualize & math handling:',
    '- HTML rendering mode is enabled. Prefer answering with one locally renderable HTML visual block by default when the answer involves summary, comparison, workflow, hierarchy, causal chain, experiment design, architecture, key contributions, limitations, or dense multi-field information.',
    '- Use compact Markdown only when the answer is very short and purely linear.',
    '- IMPORTANT FOR FORMULAS: When explaining multi-line or complex LaTeX derivations, place those equations in standard Markdown $$...$$ blocks outside the HTML block so KaTeX renders them with full fidelity, while using HTML for structured cards/diagrams/tables.',
    '- For mechanisms, pipelines, timelines, model structures, or result comparisons, you may use inline SVG for arrows, connectors, simple charts, and compact diagrams.',
    '',
    'HTML visual rules:',
    '- PaperQuay renders HTML locally so the user sees the rendered visual rather than source code.',
    '- Output either one embeddable HTML fragment or one ```html block (never duplicate both).',
    '- Use inline style attributes only. Do NOT use <style>, <script>, <iframe>, <form>, external CSS, external images, icon libraries, class selectors, or inline event handlers (onclick, etc.).',
    '- Never output <!DOCTYPE>, <html>, <head>, or <body>.',
    '- Make the root container fill the available width: width:100%; max-width:none; box-sizing:border-box; min-width:0. Avoid root max-height, overflow:auto, or overflow:scroll.',
    '- Use display:flex or display:grid with flex-wrap / repeat(auto-fit,minmax(180px,1fr)) and min-width:0 so narrow side panels wrap cleanly without horizontal clipping.',
    '- Keep visual styling restrained and academic.',
    '',
    'Final-output rules:',
    '- Return only the final answer. Never reveal hidden reasoning, planning, self-talk, or <think> content.',
  ].join('\n');

  return appendAdditionalInstructions(core, options.additionalInstructions);
}

function documentContext(options) {
  return options.documentText || (options.blocks ?? []).map((block) => block.text).join('\n\n');
}

function buildQaMessages(options = {}) {
  const htmlMode = options.answerRenderMode === 'html';
  const systemPrompt = htmlMode
    ? buildHtmlVisualQaPrompt(options)
    : buildMarkdownQaPrompt(options);

  const isMultiPaperScope = options.qaScopeMode === 'selected' || options.qaScopeMode === 'library';
  const contextParts = [];
  const title = cleanString(options.title);
  if (!isMultiPaperScope && title) {
    contextParts.push(`Paper: ${title}`);
  }
  const excerptText = budgetQaExcerptText(options.excerptText, options.maxExcerptTokens);
  if (excerptText) {
    contextParts.push(`Selected Excerpt:\n"""\n${excerptText}\n"""`);
  }
  const directiveContext = cleanString(options.directiveContext);
  if (directiveContext) {
    contextParts.push(`Pinned Direct Context:\n${directiveContext}`);
  }
  contextParts.push(`Context:\n${documentContext(options)}`);
  const contextBlock = contextParts.join('\n\n');

  const historyMessages = [];
  for (const message of Array.isArray(options.messages) ? options.messages : []) {
    const role = message?.role === 'assistant' ? 'assistant' : 'user';
    const content = typeof message?.content === 'string' ? message.content : '';
    const attachments = Array.isArray(message?.attachments) && message.attachments.length > 0
      ? [...message.attachments]
      : undefined;
    const previous = historyMessages[historyMessages.length - 1];
    if (previous && previous.role === role) {
      previous.content = [previous.content, content].filter(Boolean).join('\n\n');
      if (attachments) {
        previous.attachments = [...(previous.attachments ?? []), ...attachments];
      }
    } else {
      historyMessages.push({
        role,
        content,
        ...(attachments ? { attachments } : {}),
      });
    }
  }

  let lastUserIndex = -1;
  for (let index = historyMessages.length - 1; index >= 0; index -= 1) {
    if (historyMessages[index].role === 'user') {
      lastUserIndex = index;
      break;
    }
  }

  if (lastUserIndex >= 0) {
    const target = historyMessages[lastUserIndex];
    target.content = target.content
      ? `${contextBlock}\n\nUser Question:\n${target.content}`
      : contextBlock;
  } else {
    historyMessages.push({ role: 'user', content: contextBlock });
  }

  return [
    { role: 'system', content: systemPrompt },
    ...historyMessages,
  ];
}

module.exports = {
  DEFAULT_QA_EXCERPT_MAX_TOKENS,
  QA_PROMPT_VERSION,
  budgetQaExcerptText,
  buildAdaptiveQaRules,
  buildHtmlVisualQaPrompt,
  buildMarkdownQaPrompt,
  buildQaMessages,
};
