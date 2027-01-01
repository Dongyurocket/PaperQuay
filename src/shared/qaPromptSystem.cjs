'use strict';

function cleanString(value) { return typeof value === 'string' ? value.trim() : ''; }

function appendAdditionalInstructions(basePrompt, additionalInstructions, maxLength = 2000) {
  const extra = typeof additionalInstructions === 'string' ? additionalInstructions.trim() : '';
  if (!extra) return basePrompt;
  const bounded = extra.slice(0, maxLength);
  return [
    basePrompt,
    '',
    'Additional user preferences (apply only when consistent with the core evidence, citation, and output format rules above; never fabricate facts or bypass evidence boundaries):',
    bounded,
  ].join('\n');
}

function appendQaPolicyLayers(core, additionalInstructions, skill) {
  if (!skill) return appendAdditionalInstructions(core, additionalInstructions);
  const hints = skill.retrievalHints ?? {};
  const priorities = [
    hints.preferOutlineFirst ? 'outline first' : '',
    hints.preferFiguresAndTables ? 'figures and tables' : '',
    hints.preferAnnotations ? 'annotations (user commentary, not paper findings)' : '',
  ].filter(Boolean).join('; ');
  const layered = [
    'L1 — Core evidence and citation rules take precedence over L2 and L3.',
    core,
    'Never present user notes or annotations as original paper findings. Label their provenance explicitly.',
    'An illustrative calculation may use explicitly assumed inputs with a provided equation; label it as an illustration, never a measured paper result.',
    '',
    `L2 — Research mode: ${skill.id} (${skill.version}). Subordinate to L1.`,
    skill.promptDelta,
    ...(priorities ? [`Retrieval priorities: ${priorities}.`] : []),
    ...(additionalInstructions?.trim() ? ['L3 — User preferences. On any evidence-rule conflict L1 takes precedence; L2 takes precedence over L3.'] : []),
  ].join('\n');
  return appendAdditionalInstructions(layered, additionalInstructions);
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

const MAX_LOCKED_SECTION_TITLE_CHARS = 160;

/**
 * Extract a short, single-line heading label (<= 160 chars) for system-prompt section guidance.
 * Never allows a multi-line 20k-token locked chapter body to leak into `system` instructions.
 */
function normalizeLockedSectionTitle(raw, maxLen = MAX_LOCKED_SECTION_TITLE_CHARS) {
  const cleaned = cleanString(raw);
  if (!cleaned) return '';
  let candidate = cleaned;
  const headerMatch = cleaned.match(/^\[Locked Chapter Context:\s*([^\r\n\]]+)/i);
  if (headerMatch && headerMatch[1]) {
    candidate = headerMatch[1].trim();
  } else {
    const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
    candidate = firstLine.trim();
  }
  const singleLine = candidate.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  return singleLine.length > maxLen ? singleLine.slice(0, maxLen).trimEnd() : singleLine;
}

function resolveLongDocumentContext(options = {}) {
  const adaptive = options?.adaptiveRetrieval && typeof options.adaptiveRetrieval === 'object'
    ? options.adaptiveRetrieval
    : {};
  const rawPageCount = options?.pageCount ?? adaptive.pageCount;
  const pageCount = Number.isFinite(Number(rawPageCount)) && Number(rawPageCount) > 0
    ? Math.trunc(Number(rawPageCount))
    : null;
  const docType = cleanString(options?.docType ?? adaptive.docType);
  const isLongDocument = options?.isLongDocument === true
    || adaptive.isLongDocument === true
    || (pageCount !== null && pageCount >= 50);
  const outlinePreferred = options?.outlinePreferred === true
    || adaptive.outlinePreferred === true
    || isLongDocument
    || (pageCount !== null && pageCount >= 25);
  const rawConfidence = options?.structureConfidence ?? adaptive.structureConfidence;
  const parsedConfidence = rawConfidence !== undefined && rawConfidence !== null && rawConfidence !== ''
    ? Number(rawConfidence)
    : NaN;
  const structureConfidence = Number.isFinite(parsedConfidence)
    ? Math.max(0, Math.min(1, parsedConfidence))
    : null;
  const rawSelectedNodes = options?.selectedNodeIds ?? adaptive.selectedNodeIds;
  const selectedNodeIds = Array.isArray(rawSelectedNodes)
    ? rawSelectedNodes.map(cleanString).filter(Boolean)
    : [];
  const lockedSectionTitle = normalizeLockedSectionTitle(
    options?.lockedSectionTitle
    ?? adaptive.lockedSectionTitle
    ?? options?.selectedSectionPathPrefix
    ?? adaptive.selectedSectionPathPrefix
    ?? options?.lockedSectionPrefix
    ?? adaptive.lockedSectionPrefix,
  );
  return {
    pageCount,
    docType,
    isLongDocument,
    outlinePreferred,
    structureConfidence,
    selectedNodeIds,
    lockedSectionTitle,
  };
}

function buildLongDocumentPromptGuidance(options = {}, skill = null) {
  const ctx = resolveLongDocumentContext(options);
  if (!ctx.isLongDocument && !ctx.outlinePreferred && !(ctx.pageCount !== null && ctx.pageCount >= 25)) {
    return '';
  }

  const metaParts = [];
  if (ctx.docType) metaParts.push(`docType=${ctx.docType}`);
  if (ctx.pageCount !== null) metaParts.push(`pageCount=${ctx.pageCount}`);
  if (ctx.structureConfidence !== null) metaParts.push(`structureConfidence=${ctx.structureConfidence.toFixed(2)}`);
  const header = metaParts.length > 0
    ? `Long-document navigation guidance (${metaParts.join(', ')}):`
    : 'Long-document navigation guidance:';

  const hints = skill?.longDocumentHints && typeof skill.longDocumentHints === 'object'
    ? skill.longDocumentHints
    : null;
  const defaultOutlineDepth = Number.isInteger(hints?.outlineDefaultMaxDepth) && hints.outlineDefaultMaxDepth >= 1 && hints.outlineDefaultMaxDepth <= 6
    ? hints.outlineDefaultMaxDepth
    : 2;

  const lines = [
    header,
    `- Inspect the document structure first using paginated get_paper_outline (start at maxDepth: ${defaultOutlineDepth}, then drill down with parentNodeId, offset/limit, or query) instead of scanning blindly.`,
    '- Narrow targeted queries with search_evidence using nodeId, sectionPathPrefix, or 1-based pageStart/pageEnd filters so distant chapters do not dilute precision.',
    `- Read coherent passages sequentially via read_section(nodeId, offsetChunks, maxTokens) or read_paper_pages (${ctx.isLongDocument ? 'up to 5 pages per call' : '1–3 pages per call'}).`,
    '- Discover tables and figures first with list_paper_figures_and_tables (filtering by keyword, pageStart/pageEnd, or kinds) before calling read_paper_figure.',
  ];

  if (ctx.structureConfidence !== null && ctx.structureConfidence < 0.6) {
    lines.push(
      `- Low structure confidence warning (${ctx.structureConfidence.toFixed(2)}): PDF bookmarks or detected headings may be incomplete or noisy; combine outline page ranges with keyword/hybrid search_evidence queries instead of relying on outline titles alone.`,
    );
  }

  if (ctx.lockedSectionTitle || ctx.selectedNodeIds.length > 0) {
    const scopeLabel = [
      ctx.lockedSectionTitle ? `section="${ctx.lockedSectionTitle}"` : '',
      ctx.selectedNodeIds.length > 0 ? `nodes=[${ctx.selectedNodeIds.slice(0, 6).join(', ')}]` : '',
    ].filter(Boolean).join(', ');
    lines.push(`- Active section scope (${scopeLabel}): prioritize evidence within the selected section first, and fetch cross-chapter context only when explicitly needed.`);
  }

  if (hints?.preferChapterMapReduce) {
    lines.push('- For whole-document or cross-chapter synthesis, cover each relevant chapter systematically rather than stopping after the first matching section.');
  }

  return lines.join('\n');
}

function buildAdaptiveQaRules(responseLanguage, options) {
  const base = [
    'Adaptive retrieval rules:',
    '- Assess whether Round-0 context and seeds suffice; if so answer directly without calling tools.',
    '- Run independent queries in parallel; alternate Chinese and English terminology and symbols, using mode: "keyword" for exact terms.',
    '- Consult the outline before locating sections; read_paper_pages covers 1–3 pages, or use expand_chunk_context with an existing Sn.',
    '- Never repeat identical tool calls. If evidence remains missing, stop and acknowledge the gap.',
    '- Use only actual seed or tool evidence identifiers [S1], [S2]; never invent them or confuse them with bibliography references [1].',
    '- Omit filler introductions on tool-calling rounds. In HTML visual mode output renderable HTML only in the final answer.',
    `- Answer in ${responseLanguage}.`,
  ].join('\n');
  if (!options) return base;
  const longDocGuidance = buildLongDocumentPromptGuidance(options);
  return longDocGuidance ? `${base}\n\n${longDocGuidance}` : base;
}

function buildMarkdownQaPrompt(options = {}, skill = null) {
  const responseLanguage = resolveResponseLanguage(options);
  const longDocGuidance = buildLongDocumentPromptGuidance(options, skill);
  const core = [
    buildCoreResearchQaRules(responseLanguage),
    ...(options?.adaptiveRetrieval?.enabled === true ? ['', buildAdaptiveQaRules(responseLanguage)] : []),
    ...(longDocGuidance ? ['', longDocGuidance] : []),
    '',
    'Formatting & clarity:',
    '- Lead with the direct conclusion, then present mechanism, evidence, and limitations concisely.',
    '- Use ## headings when an answer has multiple parts; use Markdown tables for comparisons.',
    '- Use $...$ for inline math and $$...$$ for display equations.',
    '- Return only the final answer; never leak meta-talk or <think> tags.',
  ].join('\n');

  return appendQaPolicyLayers(core, options.additionalInstructions, skill);
}

function buildHtmlVisualQaPrompt(options = {}, skill = null) {
  const responseLanguage = resolveResponseLanguage(options);
  const longDocGuidance = buildLongDocumentPromptGuidance(options, skill);
  const core = [
    buildCoreResearchQaRules(responseLanguage),
    ...(options?.adaptiveRetrieval?.enabled === true ? ['', buildAdaptiveQaRules(responseLanguage)] : []),
    ...(longDocGuidance ? ['', longDocGuidance] : []),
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

  return appendQaPolicyLayers(core, options.additionalInstructions, skill);
}

module.exports = {
  buildMarkdownQaPrompt,
  buildHtmlVisualQaPrompt,
  buildAdaptiveQaRules,
  buildLongDocumentPromptGuidance,
};
