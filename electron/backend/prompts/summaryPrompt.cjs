'use strict';

const { PROMPT_VERSIONS, SUMMARY_PROMPT_VERSION } = require('../../../src/shared/promptVersions.cjs');
const {
  appendAdditionalInstructions,
  isCorruptedSummaryText,
  parseJsonObjectTolerant,
  parseStrictJsonObject,
} = require('./jsonHelpers.cjs');
const { estimateTextTokens } = require('./tokenBudget.cjs');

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

const OVERVIEW_DOC_TYPES = Object.freeze(['thesis', 'textbook', 'report', 'manual', 'paper']);

/** @type {Readonly<Record<'thesis' | 'textbook' | 'report' | 'manual' | 'paper', Readonly<{ label: string; nodeFocus: readonly string[]; documentFocus: readonly string[]; }>>>} */
const OVERVIEW_DOC_TYPE_GUIDANCE = Object.freeze({
  thesis: Object.freeze({
    label: 'Thesis / Dissertation',
    nodeFocus: Object.freeze([
      'Research question and sub-problems addressed in this chapter/section',
      'Specific chapter contributions and how they advance the overall thesis',
      'Modeling assumptions, theoretical framework, and boundary conditions',
      'Experimental or simulation validation setup, datasets/cases, and quantitative metrics',
      'Explicit limitations, error sources, and unresolved gaps grounded in supplied locators',
    ]),
    documentFocus: Object.freeze([
      'Overarching research question and thesis narrative arc',
      'Chapter-by-chapter contributions synthesized strictly from chapter summaries',
      'Core modeling assumptions and validation methodology across chapters',
      'Consolidated experimental/simulation findings and explicit thesis limitations',
    ]),
  }),
  textbook: Object.freeze({
    label: 'Textbook / Monograph',
    nodeFocus: Object.freeze([
      'Core concepts, definitions, and intuition introduced in this section',
      'Key theorems, laws, derivations, and numbered equations with symbol meanings',
      'Chapter and prerequisite dependencies (what earlier/later topics this relies on)',
      'Worked example patterns, solution procedures, and exercise methods',
    ]),
    documentFocus: Object.freeze([
      'Curriculum scope and conceptual progression across chapters',
      'Foundational theorems, governing equations, and conceptual dependencies',
      'Recommended reading path and worked/exercise methodology highlights',
      'Scope boundaries and advanced prerequisites noted in the chapters',
    ]),
  }),
  report: Object.freeze({
    label: 'Technical / Research Report',
    nodeFocus: Object.freeze([
      'Executive findings and primary conclusions of this section',
      'Concrete data, quantitative metrics, benchmarks, and comparisons',
      'Methodology, data sources, and analytical scope boundaries',
      'Actionable recommendations, risks, and explicit caveats grounded in supplied evidence',
    ]),
    documentFocus: Object.freeze([
      'Executive findings and strategic conclusions across the report',
      'Key quantitative metrics, trends, and comparative evidence',
      'Methodology and scope boundaries across chapters',
      'Prioritized recommendations and explicit caveats',
    ]),
  }),
  manual: Object.freeze({
    label: 'Engineering / Reference Manual',
    nodeFocus: Object.freeze([
      'Step-by-step procedures, operational workflows, and usage sequences',
      'Parameters, tolerances, limits, and hard operational constraints',
      'Configuration options, troubleshooting steps, and error handling rules',
      'Safety boundaries, warnings, and failure-prevention requirements',
    ]),
    documentFocus: Object.freeze([
      'Core operational procedures and end-to-end workflows',
      'Critical parameters, configuration constraints, and error-handling map',
      'Safety boundaries, compliance warnings, and reference lookup guide',
      'Operational caveats and unsupported conditions noted in sections',
    ]),
  }),
  paper: Object.freeze({
    label: 'Academic Paper',
    nodeFocus: Object.freeze([
      'Section claims, problem framing, and core arguments',
      'Method details, architecture, formulations, and key assumptions',
      'Quantitative findings, baselines, ablations, and empirical evidence',
      'Caveats, edge cases, and stated limitations without generic filler',
    ]),
    documentFocus: Object.freeze([
      'Core claims and contributions across sections',
      'Methodology and experimental validation synthesis',
      'Quantitative findings and primary takeaways',
      'Explicit caveats and limitations',
    ]),
  }),
});

/**
 * Normalize a document type to one of OVERVIEW_DOC_TYPES.
 * @param {unknown} rawDocType
 * @returns {'thesis' | 'textbook' | 'report' | 'manual' | 'paper'}
 */
function normalizeOverviewDocType(rawDocType) {
  const value = typeof rawDocType === 'string' ? rawDocType.trim().toLowerCase() : '';
  if (!value) return 'paper';
  if (value === 'thesis' || value === 'dissertation' || value === 'phd-thesis' || value === 'master-thesis') {
    return 'thesis';
  }
  if (value === 'textbook' || value === 'book' || value === 'monograph' || value === 'coursebook') {
    return 'textbook';
  }
  if (value === 'report' || value === 'technical-report' || value === 'tech-report' || value === 'whitepaper') {
    return 'report';
  }
  if (value === 'manual' || value === 'handbook' || value === 'guide' || value === 'specification' || value === 'reference') {
    return 'manual';
  }
  if (value === 'paper' || value === 'article' || value === 'journal-article' || value === 'conference-paper') {
    return 'paper';
  }
  return 'paper';
}

/**
 * Resolve canonical 1-based page bounds (`pageStart`, `pageEnd`, `pageNumber`) and
 * 0-based page indices (`pageIndex`, `pageEndIndex`) from an outline node or chapter card.
 *
 * Handles both:
 * - 0-based `rag_nodes` / `ragStore.getDocumentOutlineTree` rows (`pageStart: 0..N-1`,
 *   `pageEnd: 0..N-1`, `pageNumber: pageStart + 1`, snake_case `page_start`/`page_end`,
 *   explicit `pageStartIndex`/`pageIndex`, or `options.zeroBased === true`), and
 * - already 1-based chapter cards / descriptors (`pageStart >= 1` without a `+1` `pageNumber` offset).
 *
 * @param {Record<string, any> | null | undefined} node
 * @param {{ zeroBased?: boolean }} [options]
 * @returns {{ pageStart: number; pageEnd: number; pageNumber: number; pageIndex: number; pageEndIndex: number } | null}
 */
function resolveNodeOneBasedPages(node, options = {}) {
  if (!node || typeof node !== 'object') return null;

  /** @param {unknown} value */
  const toInt = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isInteger(num) ? num : null;
  };

  // 1. Explicit 0-based index fields (`pageStartIndex`, `pageIndex`, or raw SQLite `page_start`)
  const explicitZeroStart = toInt(node.pageStartIndex ?? node.pageIndex ?? node.page_index ?? node.page_start);
  const explicitZeroEnd = toInt(node.pageEndIndex ?? node.page_end_index ?? node.page_end);
  if (explicitZeroStart !== null && explicitZeroStart >= 0) {
    const start1 = explicitZeroStart + 1;
    const end1 = explicitZeroEnd !== null && explicitZeroEnd >= explicitZeroStart
      ? explicitZeroEnd + 1
      : start1;
    return {
      pageStart: start1,
      pageEnd: end1,
      pageNumber: start1,
      pageIndex: start1 - 1,
      pageEndIndex: end1 - 1,
    };
  }

  // 2. CamelCase `pageStart`/`pageEnd` + optional 1-based `pageNumber`
  const rawStart = toInt(node.pageStart);
  const rawEnd = toInt(node.pageEnd);
  const rawPageNumber = toInt(node.pageNumber);
  const validPageNumber = rawPageNumber !== null && rawPageNumber >= 1 ? rawPageNumber : null;

  if (rawStart !== null && rawStart >= 0) {
    const isZeroBased = options?.zeroBased === true
      || rawStart === 0
      || (validPageNumber !== null && validPageNumber === rawStart + 1);
    const start1 = isZeroBased ? rawStart + 1 : rawStart;
    if (start1 < 1) return null;
    const endCandidate = rawEnd !== null && rawEnd >= 0
      ? (isZeroBased ? rawEnd + 1 : rawEnd)
      : start1;
    const end1 = Math.max(start1, endCandidate);
    return {
      pageStart: start1,
      pageEnd: end1,
      pageNumber: start1,
      pageIndex: start1 - 1,
      pageEndIndex: end1 - 1,
    };
  }

  if (validPageNumber !== null) {
    const endCandidate = rawEnd !== null && rawEnd >= validPageNumber ? rawEnd : validPageNumber;
    return {
      pageStart: validPageNumber,
      pageEnd: endCandidate,
      pageNumber: validPageNumber,
      pageIndex: validPageNumber - 1,
      pageEndIndex: endCandidate - 1,
    };
  }

  return null;
}

/**
 * Format a canonical 1-based page range label from a node descriptor.
 * @param {Record<string, any> | null | undefined} node
 * @param {{ zeroBased?: boolean }} [options]
 * @returns {string}
 */
function formatNodePageRange(node, options = {}) {
  const resolved = resolveNodeOneBasedPages(node, options);
  if (!resolved) return '';
  if (resolved.pageEnd > resolved.pageStart) return `pp. ${resolved.pageStart}-${resolved.pageEnd}`;
  return `p. ${resolved.pageStart}`;
}

/**
 * Format section path array or string into a readable breadcrumb.
 * @param {unknown} sectionPath
 * @returns {string}
 */
function formatNodeSectionPath(sectionPath) {
  if (Array.isArray(sectionPath)) {
    return sectionPath
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean)
      .join(' > ');
  }
  if (typeof sectionPath === 'string') {
    const trimmed = sectionPath.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((part) => (typeof part === 'string' ? part.trim() : '')).filter(Boolean).join(' > ');
        }
      } catch {}
    }
    return trimmed;
  }
  return '';
}

/**
 * Build system & user prompts for summarizing a single long-document outline node
 * (either a leaf section from raw chunks or a parent chapter synthesized from child summaries).
 *
 * @param {{
 *   docType?: string;
 *   node?: Record<string, any>;
 *   sectionText?: string;
 *   responseLanguage?: string;
 *   paperTitle?: string;
 *   childSummaries?: Array<Record<string, any>>;
 *   additionalInstructions?: string;
 * }} [options]
 * @returns {{
 *   docType: 'thesis' | 'textbook' | 'report' | 'manual' | 'paper';
 *   systemPrompt: string;
 *   userPrompt: string;
 *   messages: Array<{ role: 'system' | 'user'; content: string }>;
 * }}
 */
function buildLongDocNodeSummaryPrompt(options = {}) {
  const docType = normalizeOverviewDocType(options.docType);
  const guidance = OVERVIEW_DOC_TYPE_GUIDANCE[docType];
  const outputLanguage = normalizeSummaryLanguage(options.responseLanguage);
  const node = options.node && typeof options.node === 'object' ? options.node : {};
  const childSummaries = Array.isArray(options.childSummaries) ? options.childSummaries : [];
  const isParentSynthesis = childSummaries.length > 0;
  const resolvedPages = resolveNodeOneBasedPages(node);
  const pageRange = formatNodePageRange(node);
  const sectionPath = formatNodeSectionPath(node.sectionPath);

  const systemCore = [
    `You are PaperQuay's long-document chapter/section overview generator (doc_type: ${docType} - ${guidance.label}).`,
    isParentSynthesis
      ? 'Synthesize this parent chapter card strictly from the supplied child section summaries (and optional chapter introduction text). Do not invent facts absent from the supplied summaries.'
      : 'Summarize this document section strictly from the supplied section chunks. Never fabricate metrics, equations, theorems, parameters, or conclusions.',
    `Write all user-visible values in ${outputLanguage}. Preserve exact mathematical symbols, equation numbers, table/figure labels, and technical identifiers.`,
    'Template focus for this document type:',
    ...guidance.nodeFocus.map((item) => `- ${item}`),
    'Evidence & grounding requirements:',
    '- Every item in keyPoints MUST cite ONLY page numbers (e.g., p. 12 or pp. 12-15), section headings/numbers, or chunk IDs (e.g., chunk:c1) that actually appear in the supplied input.',
    '- NEVER fabricate, guess, or extrapolate page numbers. When page numbers are missing or unavailable in the supplied input, omit page numbers and cite the exact section heading/number or chunk ID instead (and return "" for pageRange).',
    '- Keep the card concise, high-signal, and free of boilerplate filler; if the input covers multiple merged subsections, capture the substantive takeaways across all included subsections.',
    'Return compact JSON ONLY (no Markdown code fences, no commentary, no <think> blocks) with this exact object shape:',
    '{"summary":"concise 2-4 sentence synthesis grounded with supplied page/section/chunk refs","keyPoints":["point 1 (p. X, or section heading / chunk ID if page unavailable)","point 2"],"keyEquationsOrTables":["Eq. (3.1): ... or Table 2.1: ..."],"pageRange":"pp. X-Y (or empty string if no page numbers supplied)"}',
    'Escape LaTeX backslashes inside JSON strings (e.g., "\\\\alpha", "\\\\frac{a}{b}").',
  ].join('\n');

  const systemPrompt = appendAdditionalInstructions(systemCore, options.additionalInstructions);

  const userPayload = {
    docType,
    paperTitle: typeof options.paperTitle === 'string' ? options.paperTitle.trim() : '',
    node: {
      nodeId: typeof node.nodeId === 'string' ? node.nodeId : '',
      title: typeof node.title === 'string' ? node.title : '',
      depth: Number.isFinite(Number(node.depth)) ? Number(node.depth) : 1,
      role: typeof node.role === 'string' ? node.role : 'body',
      sectionPath,
      pageRange,
      ...(resolvedPages ? { pageStart: resolvedPages.pageStart, pageEnd: resolvedPages.pageEnd } : {}),
      ...(Number.isInteger(Number(node.chunkCount)) ? { chunkCount: Number(node.chunkCount) } : {}),
    },
    ...(isParentSynthesis
      ? {
          childSummaries: childSummaries.map((child) => ({
            nodeId: typeof child?.nodeId === 'string' ? child.nodeId : '',
            title: typeof child?.title === 'string' ? child.title : '',
            pageRange: typeof child?.pageRange === 'string' && child.pageRange.trim()
              ? child.pageRange.trim()
              : formatNodePageRange(child),
            summary: typeof child?.summary === 'string'
              ? child.summary.trim()
              : (typeof child?.summaryText === 'string' ? child.summaryText.trim() : ''),
            ...(Array.isArray(child?.keyPoints) && child.keyPoints.length ? { keyPoints: child.keyPoints } : {}),
            ...(Array.isArray(child?.keyEquationsOrTables) && child.keyEquationsOrTables.length
              ? { keyEquationsOrTables: child.keyEquationsOrTables }
              : {}),
          })),
        }
      : {}),
    ...(typeof options.sectionText === 'string' && options.sectionText.trim()
      ? { sectionText: options.sectionText.trim() }
      : {}),
  };

  const userPrompt = JSON.stringify(userPayload);

  return {
    docType,
    systemPrompt,
    userPrompt,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
}

/**
 * Build system & user prompts for synthesizing the top-level document guide
 * strictly from persisted chapter summaries.
 *
 * @param {{
 *   docType?: string;
 *   paperTitle?: string;
 *   pageCount?: number;
 *   structureInventory?: string;
 *   prefaceContext?: Array<Record<string, any>>;
 *   chapterSkeleton?: Array<Record<string, any>>;
 *   chapterSummaries?: Array<Record<string, any>>;
 *   responseLanguage?: string;
 *   additionalInstructions?: string;
 * }} [options]
 * @returns {{
 *   docType: 'thesis' | 'textbook' | 'report' | 'manual' | 'paper';
 *   systemPrompt: string;
 *   userPrompt: string;
 *   messages: Array<{ role: 'system' | 'user'; content: string }>;
 * }}
 */
function buildLongDocDocumentOverviewPrompt(options = {}) {
  const docType = normalizeOverviewDocType(options.docType);
  const guidance = OVERVIEW_DOC_TYPE_GUIDANCE[docType];
  const outputLanguage = normalizeSummaryLanguage(options.responseLanguage);
  const chapterSummaries = Array.isArray(options.chapterSummaries) ? options.chapterSummaries : [];
  const pageCount = Number.isFinite(Number(options.pageCount)) && Number(options.pageCount) >= 0
    ? Math.trunc(Number(options.pageCount))
    : 0;

  const systemCore = [
    `You are PaperQuay's long-document reading guide synthesizer (doc_type: ${docType} - ${guidance.label}).`,
    'Synthesize a structured top-level document guide STRICTLY from the persisted chapter summaries supplied in the user message.',
    'ZERO FABRICATION: Do not invent chapters, page numbers, metrics, theorems, equations, datasets, or conclusions that are not grounded in the supplied chapter summaries.',
    'Page & section locator rules: cite ONLY page ranges (p. X / pp. X-Y) or chapter/section headings that actually appear in the supplied chapter summaries. When page numbers are missing or unavailable for a chapter, NEVER fabricate page numbers — cite the chapter title instead.',
    `Write every user-visible string value in ${outputLanguage}.`,
    'Document synthesis focus for this doc_type:',
    ...guidance.documentFocus.map((item) => `- ${item}`),
    'Return compact JSON ONLY (no Markdown fences, no commentary, no <think> blocks) with this exact object shape:',
    '{"title":"document title","executiveSummary":"concise whole-document synthesis grounded in chapter summaries","coreThemes":["theme 1","theme 2"],"readingGuide":"how to navigate chapters and dependencies using only supplied page ranges or chapter titles","keyTakeaways":["takeaway 1","takeaway 2"],"limitationsOrCaveats":"explicit limitations/caveats reported across chapters"}',
    'Focus the entire response budget on these top-level synthesis fields — do NOT repeat individual chapter summaries in a "chapters" array. Escape LaTeX backslashes inside JSON strings.',
  ].join('\n');

  const systemPrompt = appendAdditionalInstructions(systemCore, options.additionalInstructions);

  const userPayload = {
    docType,
    paperTitle: typeof options.paperTitle === 'string' ? options.paperTitle.trim() : '',
    pageCount,
    ...(typeof options.structureInventory === 'string' && options.structureInventory.trim()
      ? { structureInventory: options.structureInventory.trim() }
      : {}),
    ...(Array.isArray(options.prefaceContext) && options.prefaceContext.length > 0
      ? { prefaceContext: options.prefaceContext }
      : {}),
    ...(Array.isArray(options.chapterSkeleton) && options.chapterSkeleton.length > 0
      ? { chapterSkeleton: options.chapterSkeleton }
      : {}),
    chapterSummaries: chapterSummaries.map((chapter) => ({
      nodeId: typeof chapter?.nodeId === 'string' ? chapter.nodeId : '',
      title: typeof chapter?.title === 'string' ? chapter.title : '',
      pageRange: typeof chapter?.pageRange === 'string' && chapter.pageRange.trim()
        ? chapter.pageRange.trim()
        : formatNodePageRange(chapter),
      summary: typeof chapter?.summary === 'string'
        ? chapter.summary.trim()
        : (typeof chapter?.summaryText === 'string' ? chapter.summaryText.trim() : ''),
      ...(Array.isArray(chapter?.keyPoints) && chapter.keyPoints.length ? { keyPoints: chapter.keyPoints } : {}),
      ...(Array.isArray(chapter?.keyEquationsOrTables) && chapter.keyEquationsOrTables.length
        ? { keyEquationsOrTables: chapter.keyEquationsOrTables }
        : {}),
    })),
  };

  const userPrompt = JSON.stringify(userPayload);

  return {
    docType,
    systemPrompt,
    userPrompt,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
}

/**
 * Build system & user prompts for intermediate Group-and-Reduce synthesis of a
 * contiguous group of top-level chapters when total chapter cards exceed the
 * final document overview input token budget (Module 7 D23).
 *
 * @param {{
 *   docType?: string;
 *   paperTitle?: string;
 *   groupTitle?: string;
 *   groupId?: string;
 *   chapterSummaries?: Array<Record<string, any>>;
 *   responseLanguage?: string;
 *   additionalInstructions?: string;
 * }} [options]
 * @returns {{
 *   docType: 'thesis' | 'textbook' | 'report' | 'manual' | 'paper';
 *   systemPrompt: string;
 *   userPrompt: string;
 *   messages: Array<{ role: 'system' | 'user'; content: string }>;
 * }}
 */
function buildLongDocChapterGroupPrompt(options = {}) {
  const docType = normalizeOverviewDocType(options.docType);
  const guidance = OVERVIEW_DOC_TYPE_GUIDANCE[docType];
  const outputLanguage = normalizeSummaryLanguage(options.responseLanguage);
  const chapterSummaries = Array.isArray(options.chapterSummaries) ? options.chapterSummaries : [];
  const groupTitle = typeof options.groupTitle === 'string' ? options.groupTitle.trim() : '';
  const groupId = typeof options.groupId === 'string' ? options.groupId.trim() : '';

  let minPage = null;
  let maxPage = null;
  for (const chapter of chapterSummaries) {
    const resolved = resolveNodeOneBasedPages(chapter);
    if (!resolved) continue;
    if (minPage === null || resolved.pageStart < minPage) minPage = resolved.pageStart;
    if (maxPage === null || resolved.pageEnd > maxPage) maxPage = resolved.pageEnd;
  }
  const groupPageRange = minPage !== null
    ? (maxPage !== null && maxPage > minPage ? `pp. ${minPage}-${maxPage}` : `p. ${minPage}`)
    : '';

  const systemCore = [
    `You are PaperQuay's long-document chapter-group synthesis reducer (doc_type: ${docType} - ${guidance.label}).`,
    'Condense this contiguous group of chapter summaries into a single high-signal intermediate group summary for final whole-document overview synthesis.',
    'ZERO FABRICATION: Synthesize strictly from the supplied chapter summaries. Never invent metrics, equations, theorems, chapters, or conclusions.',
    'Evidence & grounding requirements:',
    '- Every item in keyPoints MUST cite ONLY page numbers (p. X / pp. X-Y) or chapter/section titles that actually appear in the supplied chapter summaries.',
    '- NEVER fabricate page numbers; when page numbers are missing or unavailable, cite the chapter title instead (and return "" for pageRange).',
    `Write every user-visible string value in ${outputLanguage}. Preserve exact mathematical symbols, equation numbers, table/figure labels, and technical identifiers.`,
    'Synthesis focus for this doc_type:',
    ...guidance.documentFocus.map((item) => `- ${item}`),
    'Return compact JSON ONLY (no Markdown code fences, no commentary, no <think> blocks) with this exact object shape:',
    '{"summary":"concise 3-5 sentence synthesis spanning all supplied chapters in this group","keyPoints":["point 1 (chapter title or supplied p. X)","point 2"],"keyEquationsOrTables":["Eq. ... or Table ..."],"pageRange":"pp. X-Y (or empty string if unavailable)"}',
    'Escape LaTeX backslashes inside JSON strings (e.g., "\\\\alpha", "\\\\frac{a}{b}").',
  ].join('\n');

  const systemPrompt = appendAdditionalInstructions(systemCore, options.additionalInstructions);

  const userPrompt = JSON.stringify({
    docType,
    paperTitle: typeof options.paperTitle === 'string' ? options.paperTitle.trim() : '',
    ...(groupId ? { groupId } : {}),
    groupTitle,
    pageRange: groupPageRange,
    chapterSummaries: chapterSummaries.map((chapter) => ({
      nodeId: typeof chapter?.nodeId === 'string' ? chapter.nodeId : '',
      title: typeof chapter?.title === 'string' ? chapter.title : '',
      pageRange: typeof chapter?.pageRange === 'string' && chapter.pageRange.trim()
        ? chapter.pageRange.trim()
        : formatNodePageRange(chapter),
      summary: typeof chapter?.summary === 'string'
        ? chapter.summary.trim()
        : (typeof chapter?.summaryText === 'string' ? chapter.summaryText.trim() : ''),
      ...(Array.isArray(chapter?.keyPoints) && chapter.keyPoints.length ? { keyPoints: chapter.keyPoints } : {}),
      ...(Array.isArray(chapter?.keyEquationsOrTables) && chapter.keyEquationsOrTables.length
        ? { keyEquationsOrTables: chapter.keyEquationsOrTables }
        : {}),
    })),
  });

  return {
    docType,
    systemPrompt,
    userPrompt,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };
}

/**
 * Format a normalized node summary object into clean human-readable Markdown
 * for persistence in `rag_nodes.summary_text` and indexing in `rag_nodes_fts`.
 *
 * @param {{
 *   summary: string;
 *   keyPoints: string[];
 *   keyEquationsOrTables: string[];
 *   pageRange: string;
 * }} card
 * @returns {string}
 */
function formatNodeSummaryCard(card) {
  const parts = [];
  if (card.summary) {
    parts.push(card.summary);
  }
  if (card.keyPoints.length > 0) {
    parts.push(card.keyPoints.map((point) => `- ${point}`).join('\n'));
  }
  if (card.keyEquationsOrTables.length > 0) {
    parts.push(`Key equations/tables: ${card.keyEquationsOrTables.join('; ')}`);
  }
  if (card.pageRange && !parts.join('\n').includes(card.pageRange)) {
    parts.push(`[${card.pageRange}]`);
  }
  return parts.join('\n\n').trim();
}

/**
 * Parse and normalize a long-document node summary LLM response.
 * Tolerates JSON objects or plain Markdown fallback.
 *
 * @param {unknown} rawText
 * @param {{ node?: Record<string, any>; docType?: string; requireJsonObject?: boolean }} [options]
 */
function parseAndNormalizeNodeSummaryResponse(rawText, options = {}) {
  const docType = normalizeOverviewDocType(options.docType);
  const fallbackPageRange = formatNodePageRange(options.node);
  const raw = typeof rawText === 'string' ? rawText.trim() : '';

  try {
    const parsed = parseStrictJsonObject(raw);
    const summary = normalizeSummaryStringField(parsed.summary ?? parsed.overview ?? parsed.text);
    const keyPoints = normalizeSummaryArrayField(parsed.keyPoints ?? parsed.key_points ?? parsed.highlights);
    const keyEquationsOrTables = normalizeSummaryArrayField(
      parsed.keyEquationsOrTables ?? parsed.key_equations_or_tables ?? parsed.equations ?? parsed.tables,
    );
    const pageRange = normalizeSummaryStringField(parsed.pageRange ?? parsed.page_range) || fallbackPageRange;
    const effectiveSummary = summary || (keyPoints[0] ?? '');
    const corrupted = !effectiveSummary || isCorruptedSummaryText(effectiveSummary);
    const card = {
      docType,
      summary: effectiveSummary,
      keyPoints,
      keyEquationsOrTables,
      pageRange,
    };
    return {
      ...card,
      formattedText: formatNodeSummaryCard(card),
      parseValid: !corrupted,
      corrupted,
      parsedFromJson: true,
    };
  } catch {
    // Plain Markdown/text fallback when a gateway ignores json_object mode.
  }

  const cleaned = raw.replace(/^```(?:markdown|md|json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const corrupted = !cleaned || isCorruptedSummaryText(cleaned);
  const card = {
    docType,
    summary: cleaned,
    keyPoints: [],
    keyEquationsOrTables: [],
    pageRange: fallbackPageRange,
  };
  return {
    ...card,
    formattedText: formatNodeSummaryCard(card),
    parseValid: !corrupted && options.requireJsonObject !== true,
    corrupted,
    parsedFromJson: false,
  };
}

/**
 * Parse and normalize a top-level document overview LLM response.
 *
 * @param {unknown} rawText
 * @param {{
 *   docType?: string;
 *   paperTitle?: string;
 *   pageCount?: number;
 *   chapterSummaries?: Array<Record<string, any>>;
 *   requireJsonObject?: boolean;
 * }} [options]
 */
function parseAndNormalizeDocumentOverviewResponse(rawText, options = {}) {
  const docType = normalizeOverviewDocType(options.docType);
  const fallbackTitle = typeof options.paperTitle === 'string' ? options.paperTitle.trim() : '';
  const pageCount = Number.isFinite(Number(options.pageCount)) && Number(options.pageCount) >= 0
    ? Math.trunc(Number(options.pageCount))
    : 0;
  const sourceChapters = Array.isArray(options.chapterSummaries) ? options.chapterSummaries : [];
  const raw = typeof rawText === 'string' ? rawText.trim() : '';

  let parsed = null;
  try {
    parsed = parseStrictJsonObject(raw);
  } catch {
    parsed = null;
  }

  const parsedChaptersById = new Map();
  if (Array.isArray(parsed?.chapters)) {
    for (const item of parsed.chapters) {
      const nodeId = normalizeSummaryStringField(item?.nodeId);
      if (nodeId) parsedChaptersById.set(nodeId, item);
    }
  }

  const chapters = sourceChapters.map((chapter) => {
    const nodeId = typeof chapter?.nodeId === 'string' ? chapter.nodeId : '';
    const modelChapter = nodeId ? parsedChaptersById.get(nodeId) : null;
    const resolvedPages = resolveNodeOneBasedPages(chapter);
    const pageRange = (typeof chapter?.pageRange === 'string' && chapter.pageRange.trim())
      || formatNodePageRange(chapter)
      || normalizeSummaryStringField(modelChapter?.pageRange);
    const summary = normalizeSummaryStringField(modelChapter?.summary)
      || (typeof chapter?.summary === 'string' ? chapter.summary.trim() : '')
      || (typeof chapter?.summaryText === 'string' ? chapter.summaryText.trim() : '');
    return {
      nodeId,
      title: (typeof chapter?.title === 'string' && chapter.title.trim())
        || normalizeSummaryStringField(modelChapter?.title),
      ...(Number.isInteger(Number(chapter?.depth)) ? { depth: Number(chapter.depth) } : {}),
      ...(Number.isInteger(Number(chapter?.ordinal)) ? { ordinal: Number(chapter.ordinal) } : {}),
      ...(chapter?.sectionPath !== undefined ? { sectionPath: chapter.sectionPath } : {}),
      ...(resolvedPages
        ? {
            pageStart: resolvedPages.pageStart,
            pageEnd: resolvedPages.pageEnd,
            pageNumber: resolvedPages.pageNumber,
            pageStartIndex: resolvedPages.pageIndex,
            pageEndIndex: resolvedPages.pageEndIndex,
          }
        : {}),
      pageRange,
      summary,
      keyPoints: Array.isArray(chapter?.keyPoints) ? chapter.keyPoints : [],
      keyEquationsOrTables: Array.isArray(chapter?.keyEquationsOrTables) ? chapter.keyEquationsOrTables : [],
    };
  });

  if (parsed) {
    const executiveSummary = normalizeSummaryStringField(
      parsed.executiveSummary ?? parsed.overview ?? parsed.summary,
    );
    const corrupted = !executiveSummary || isCorruptedSummaryText(executiveSummary);
    return {
      docType,
      title: normalizeSummaryStringField(parsed.title) || fallbackTitle,
      pageCount,
      executiveSummary,
      coreThemes: normalizeSummaryArrayField(parsed.coreThemes ?? parsed.themes),
      readingGuide: normalizeSummaryStringField(parsed.readingGuide ?? parsed.reading_guide),
      keyTakeaways: normalizeSummaryArrayField(parsed.keyTakeaways ?? parsed.takeaways),
      limitationsOrCaveats: normalizeSummaryStringField(parsed.limitationsOrCaveats ?? parsed.limitations ?? parsed.caveats),
      chapters,
      parseValid: !corrupted,
      corrupted,
      parsedFromJson: true,
    };
  }

  const cleaned = raw.replace(/^```(?:markdown|md|json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const corrupted = !cleaned || isCorruptedSummaryText(cleaned);
  return {
    docType,
    title: fallbackTitle,
    pageCount,
    executiveSummary: cleaned,
    coreThemes: [],
    readingGuide: '',
    keyTakeaways: [],
    limitationsOrCaveats: '',
    chapters,
    parseValid: !corrupted && options.requireJsonObject !== true,
    corrupted,
    parsedFromJson: false,
  };
}

module.exports = {
  SUMMARY_PROMPT_VERSION,
  PROMPT_VERSION: PROMPT_VERSIONS.summary,
  OVERVIEW_DOC_TYPES,
  OVERVIEW_DOC_TYPE_GUIDANCE,
  buildPaperSummaryPrompt,
  buildLongDocNodeSummaryPrompt,
  buildLongDocDocumentOverviewPrompt,
  buildLongDocChapterGroupPrompt,
  estimateTextTokens,
  formatNodePageRange,
  formatNodeSummaryCard,
  normalizeOverviewDocType,
  normalizeSummaryLanguage,
  parseAndNormalizeSummaryResponse,
  parseAndNormalizeNodeSummaryResponse,
  parseAndNormalizeDocumentOverviewResponse,
  resolveNodeOneBasedPages,
  trimSummaryDocumentForContextWindow,
};
