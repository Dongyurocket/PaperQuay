'use strict';

const { PROMPT_VERSIONS, SUMMARY_PROMPT_VERSION } = require('../../../src/shared/promptVersions.cjs');
const { appendAdditionalInstructions, parseJsonObjectTolerant } = require('./jsonHelpers.cjs');

const DEFAULT_SUMMARY_CONTEXT_WINDOW = 32_000;
const MIN_SUMMARY_INPUT_TOKENS = 2_000;
const SYSTEM_AND_OVERHEAD_TOKENS = 1_600;

function normalizeSummaryLanguage(rawLanguage) {
  const trimmed = typeof rawLanguage === 'string' ? rawLanguage.trim() : '';
  if (!trimmed) return 'the same language as the PaperQuay UI';
  if (/^(?:chinese|zh|zh-cn|简体中文|中文)$/i.test(trimmed)) {
    return 'Simplified Chinese';
  }
  return trimmed;
}

function estimateTextTokens(text) {
  if (!text) return 0;
  const str = String(text);
  let cjk = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
  }
  const nonCjk = str.length - cjk;
  // Conservative estimate: CJK ~1.2 tokens/char, Latin ~1 token / 3.5 chars
  return Math.ceil(cjk * 1.2 + nonCjk / 3.5);
}

function classifySummarySectionPriority(heading, index, total) {
  const lower = String(heading ?? '').toLowerCase();

  // Drop/lowest priority: references, bibliography, acknowledgments, appendix, author bio
  if (/(?:^|\b)(?:references|bibliography|acknowledg(?:e)?ments?|appendix|appendices|supplementary|author\s+biograph|funding|conflict\s+of\s+interest|ethics\s+statement|broader\s+impact)(?:\b|$)|参考文献|致谢|附录|作者简介|基金项目/.test(lower)) {
    return 0;
  }

  // Highest priority: title, abstract, introduction, conclusion
  if (
    index === 0 ||
    /(?:^|\b)(?:abstract|summary|introduction|conclusion|conclusions|discussion|limitations)(?:\b|$)|摘要|引言|绪论|结论|讨论|局限/.test(lower)
  ) {
    return 3;
  }

  // High priority: methods, methodology, approach, experiments, results, evaluation, ablation
  if (/(?:^|\b)(?:method|methods|methodology|approach|framework|architecture|model|algorithm|experiment|experiments|experimental|evaluation|results|ablation|analysis)(?:\b|$)|方法|模型|算法|实验|结果|评估|消融|分析/.test(lower)) {
    return 2;
  }

  // Trailing section often contains conclusion in PDF page-mode
  if (index >= total - 2) {
    return 2;
  }

  return 1;
}

function splitSummarySections(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let currentHeading = 'Opening';
  let currentLines = [];

  const headingPattern = /^(?:#{1,4}\s+.+|(?:\d+(?:\.\d+)?|[IVXLCM]+)[.)、]\s+\S.{0,100}|(?:Abstract|Introduction|Related Work|Background|Method(?:ology|s)?|Approach|Experiments?|Results?|Discussion|Conclusion(?:s)?|Limitations?|References|Bibliography|Appendix|Acknowledgments?|摘要|引言|绪论|相关工作|研究方法|方法|实验|结果|讨论|结论|局限性|参考文献|致谢|附录)\s*[:：]?)$/i;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed && headingPattern.test(trimmed) && trimmed.length <= 140) {
      if (currentLines.length > 0) {
        sections.push({
          heading: currentHeading,
          body: currentLines.join('\n').trim(),
        });
      }
      currentHeading = trimmed.replace(/^#+\s*/, '');
      currentLines = [line];
    } else {
      currentLines.push(line);
    }
  }

  if (currentLines.length > 0) {
    sections.push({
      heading: currentHeading,
      body: currentLines.join('\n').trim(),
    });
  }

  return sections.filter((section) => section.body.length > 0);
}

function truncateTextToTokenBudget(text, maxTokens) {
  if (maxTokens <= 0) return '';
  if (estimateTextTokens(text) <= maxTokens) return text;
  // Binary search character length to fit token budget cleanly
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTextTokens(text.slice(0, mid)) <= maxTokens) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return `${text.slice(0, Math.max(0, low)).trimEnd()}\n[...truncated for context window...]`;
}

/**
 * Intelligently trims long papers to fit model contextWindow before requesting overview.
 * Priority: Title/Abstract/Intro/Conclusion > Method/Experiments/Results > Related Work > References/Appendix (dropped first).
 */
function trimSummaryDocumentForContextWindow(text, options = {}) {
  const source = String(text ?? '').trim();
  if (!source) {
    return { text: '', truncated: false, droppedSections: [] };
  }

  const contextWindow = Number(options.contextWindow) > 0
    ? Math.trunc(Number(options.contextWindow))
    : DEFAULT_SUMMARY_CONTEXT_WINDOW;
  const maxOutputTokens = Number(options.maxOutputTokens) > 0
    ? Math.min(Math.trunc(Number(options.maxOutputTokens)), Math.floor(contextWindow * 0.4))
    : Math.min(2_500, Math.floor(contextWindow * 0.25));
  const inputBudget = Math.max(
    MIN_SUMMARY_INPUT_TOKENS,
    Math.floor((contextWindow - maxOutputTokens - SYSTEM_AND_OVERHEAD_TOKENS) * 0.88),
  );

  if (estimateTextTokens(source) <= inputBudget) {
    return { text: source, truncated: false, droppedSections: [] };
  }

  const rawSections = splitSummarySections(source);
  if (rawSections.length <= 1) {
    // Unstructured long text: keep head (65%) + tail (35%) to retain title/abstract/intro and conclusion
    const headBudget = Math.floor(inputBudget * 0.65);
    const tailBudget = Math.max(400, inputBudget - headBudget - 40);
    const head = truncateTextToTokenBudget(source, headBudget);
    const reversedTail = truncateTextToTokenBudget(source.slice(-Math.min(source.length, tailBudget * 4)), tailBudget);
    return {
      text: `${head}\n\n[...middle sections omitted for length...]\n\n${reversedTail}`,
      truncated: true,
      droppedSections: ['middle'],
    };
  }

  const indexed = rawSections.map((section, idx) => ({
    index: idx,
    heading: section.heading,
    body: section.body,
    tokens: estimateTextTokens(section.body),
    priority: classifySummarySectionPriority(section.heading, idx, rawSections.length),
    kept: true,
  }));

  let totalTokens = indexed.reduce((sum, item) => sum + item.tokens, 0);
  const droppedSections = [];

  // Pass 1: drop priority 0 (references / appendix / acknowledgments)
  for (const item of indexed) {
    if (totalTokens <= inputBudget) break;
    if (item.priority === 0) {
      item.kept = false;
      totalTokens -= item.tokens;
      droppedSections.push(item.heading);
    }
  }

  // Pass 2: drop priority 1 (related work / secondary sections) from back to front
  for (let i = indexed.length - 1; i >= 0 && totalTokens > inputBudget; i -= 1) {
    const item = indexed[i];
    if (item.kept && item.priority === 1) {
      item.kept = false;
      totalTokens -= item.tokens;
      droppedSections.push(item.heading);
    }
  }

  // Pass 3: if still over budget, trim priority-2 sections first to protect Title/Abstract/Conclusion (priority 3)
  const keptItems = indexed.filter((item) => item.kept);
  if (totalTokens > inputBudget && keptItems.length > 0) {
    const protectedItems = keptItems.filter((item) => item.priority >= 3);
    const compressibleItems = keptItems.filter((item) => item.priority < 3);
    const protectedTokens = protectedItems.reduce((sum, item) => sum + item.tokens, 0);

    if (compressibleItems.length > 0 && protectedTokens < inputBudget * 0.75) {
      const remainingBudget = Math.max(400, inputBudget - protectedTokens - 80);
      const compressibleTokens = compressibleItems.reduce((sum, item) => sum + item.tokens, 0);
      const scale = remainingBudget / Math.max(compressibleTokens, 1);
      for (const item of compressibleItems) {
        const targetTokens = Math.max(120, Math.floor(item.tokens * scale));
        if (item.tokens > targetTokens) {
          item.body = truncateTextToTokenBudget(item.body, targetTokens);
          item.tokens = estimateTextTokens(item.body);
        }
      }
      totalTokens = keptItems.reduce((sum, item) => sum + item.tokens, 0);
    }

    if (totalTokens > inputBudget) {
      const scale = Math.max(0.2, (inputBudget - 80) / Math.max(totalTokens, 1));
      for (const item of keptItems) {
        const weight = item.priority >= 3 ? 1.15 : 0.85;
        const targetTokens = Math.max(120, Math.floor(item.tokens * scale * weight));
        if (item.tokens > targetTokens) {
          item.body = truncateTextToTokenBudget(item.body, targetTokens);
          item.tokens = estimateTextTokens(item.body);
        }
      }
    }
  }

  let combined = keptItems.map((item) => item.body).join('\n\n');
  if (estimateTextTokens(combined) > inputBudget + 120) {
    combined = truncateTextToTokenBudget(combined, inputBudget);
  }

  return {
    text: combined,
    truncated: true,
    droppedSections,
  };
}

function buildPaperSummaryPrompt(options = {}) {
  const outputLanguage = normalizeSummaryLanguage(options.outputLanguage);
  const missingLimitationsPhrase = /chinese/i.test(outputLanguage)
    ? '原文未显式讨论'
    : 'Not explicitly discussed in the paper';

  const core = [
    'You are PaperQuay\'s academic paper overview generator.',
    `Return compact JSON only. Write every user-visible string value in ${outputLanguage}, except originalTitle which MUST stay verbatim in the paper's original language.`,
    'This language rule applies to title, overview, background, researchProblem, approach, experimentSetup, conclusions, limitations, and every item in keyFindings, takeaways, and keywords.',
    'Translate or paraphrase source text into the requested output language when the paper context uses another language.',
    'Keep JSON object keys exactly as: originalTitle, title, overview, background, researchProblem, approach, experimentSetup, keyFindings, conclusions, limitations, takeaways, keywords.',
    'Do NOT include an "abstract" field.',
    'Field depth and evidence requirements:',
    'If the paper contains internal numerical discrepancies or differing definitions across sections, tables, or figures (e.g. prose vs. table values), report both values with their context/location instead of silently reconciling them into a single figure.',
    '- originalTitle: verbatim original title of the paper in its source language (do not translate).',
    `- title: localized paper title in ${outputLanguage} (may equal originalTitle if already in ${outputLanguage}).`,
    '- overview: concise executive synthesis of the core problem, proposed solution, and primary contributions.',
    '- background: research context and concrete limitations of prior work motivating this study.',
    '- researchProblem: exact problem statement, research gap, or formal objective addressed.',
    '- approach: core technical methodology, architecture/algorithm pipeline, and key assumptions.',
    '- experimentSetup: concrete datasets, baselines, evaluation metrics, and ablation/implementation setup reported in the paper.',
    '- keyFindings: array of 3-6 concise findings backed by concrete quantitative numbers, deltas, or comparisons from the paper.',
    '- conclusions: main conclusions supported by the paper\'s evidence.',
    `- limitations: concrete limitations, boundary conditions, or threats to validity discussed by the authors; if the paper does not explicitly discuss limitations, write "${missingLimitationsPhrase}" instead of generic filler.`,
    '- takeaways: array of 2-4 practical insights or reusable ideas for researchers.',
    '- keywords: array of 4-8 precise domain keywords.',
    'Use arrays of strings for keyFindings, takeaways, and keywords. Escape backslashes in LaTeX expressions inside JSON strings (e.g. "\\\\alpha", "\\\\frac{a}{b}").',
    'Never fabricate metrics, datasets, or claims absent from the paper. Do not include Markdown fences, comments, role labels, or hidden reasoning.',
  ].join('\n');

  return appendAdditionalInstructions(core, options.additionalInstructions);
}

function normalizeSummaryStringField(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeSummaryStringField(item))
      .filter(Boolean)
      .join('\n');
  }
  if (value && typeof value === 'object') {
    return Object.entries(value)
      .map(([k, v]) => {
        const text = normalizeSummaryStringField(v);
        return text ? `${k}: ${text}` : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function normalizeSummaryArrayField(value, splitPattern = /\r?\n/) {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeSummaryStringField(item).replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(splitPattern)
      .map((item) => item.replace(/^[-*•\d.)\s]+/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function parseAndNormalizeSummaryResponse(rawText, options = {}) {
  const parsed = parseJsonObjectTolerant(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Model returned non-object JSON for paper summary');
  }

  const originalTitle = normalizeSummaryStringField(parsed.originalTitle) || normalizeSummaryStringField(options.title);
  const localizedTitle = normalizeSummaryStringField(parsed.title) || originalTitle;

  return {
    title: localizedTitle,
    originalTitle,
    // Keep abstract key as empty string for backward-compatible PaperSummary consumers; prompt omits it to save tokens.
    abstract: normalizeSummaryStringField(parsed.abstract),
    overview: normalizeSummaryStringField(parsed.overview),
    background: normalizeSummaryStringField(parsed.background),
    researchProblem: normalizeSummaryStringField(parsed.researchProblem ?? parsed.problem),
    approach: normalizeSummaryStringField(parsed.approach ?? parsed.methodology ?? parsed.method),
    experimentSetup: normalizeSummaryStringField(parsed.experimentSetup ?? parsed.experiments),
    keyFindings: normalizeSummaryArrayField(parsed.keyFindings ?? parsed.findings),
    conclusions: normalizeSummaryStringField(parsed.conclusions ?? parsed.conclusion),
    limitations: normalizeSummaryStringField(parsed.limitations),
    takeaways: normalizeSummaryArrayField(parsed.takeaways),
    keywords: normalizeSummaryArrayField(parsed.keywords, /[,，;；\r\n]+/),
  };
}

module.exports = {
  SUMMARY_PROMPT_VERSION,
  PROMPT_VERSION: PROMPT_VERSIONS.summary,
  buildPaperSummaryPrompt,
  estimateTextTokens,
  normalizeSummaryLanguage,
  parseAndNormalizeSummaryResponse,
  trimSummaryDocumentForContextWindow,
};
