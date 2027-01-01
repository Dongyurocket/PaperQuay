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

const QA_PROMPT_VERSION = PROMPT_VERSIONS.qa;

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const qaSystem = require('../../../src/shared/qaPromptSystem.cjs');
const {
  getQaResearchSkill,
  validateCustomResearchSkill,
  validateCustomResearchSkillsList,
} = require('../../../src/shared/qaResearchSkills.cjs');
const { buildAdaptiveQaRules } = qaSystem;
function resolveSkill(options) {
  const custom = validateCustomResearchSkillsList(options.customResearchSkills, options.qaQuickTemplates).skills;
  if (options.researchSkill?.custom === true) {
    return validateCustomResearchSkill(options.researchSkill, custom, options.qaQuickTemplates).skill;
  }
  return options.researchSkill ?? getQaResearchSkill(options.researchSkillId, custom);
}
function buildMarkdownQaPrompt(options = {}) {
  return qaSystem.buildMarkdownQaPrompt(options, resolveSkill(options));
}
function buildHtmlVisualQaPrompt(options = {}) {
  return qaSystem.buildHtmlVisualQaPrompt(options, resolveSkill(options));
}

function documentContext(options) {
  return options.documentText || (options.blocks ?? []).map((block) => block.text).join('\n\n');
}

function buildQaMessages(options = {}) {
  const htmlMode = options.answerRenderMode === 'html';
  const systemPrompt = htmlMode
    ? buildHtmlVisualQaPrompt(options)
    : buildMarkdownQaPrompt(options);

  const lockedSectionContent = cleanString(
    options.lockedSectionContent
    || options.adaptiveRetrieval?.lockedSectionContent,
  );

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
  let docText = documentContext(options);
  if (lockedSectionContent && typeof docText === 'string' && docText.trim().startsWith(lockedSectionContent)) {
    // Defense-in-depth: never duplicate the locked chapter body inside per-turn context.
    docText = docText.trim().slice(lockedSectionContent.length).trimStart();
  }
  if (docText || !lockedSectionContent) {
    contextParts.push(`Context:\n${docText}`);
  }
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
    if (contextBlock) {
      target.content = target.content
        ? `${contextBlock}\n\nUser Question:\n${target.content}`
        : contextBlock;
    }
  } else if (contextBlock) {
    historyMessages.push({ role: 'user', content: contextBlock });
  }

  // Place locked single-chapter content ONCE in a fixed pre-history user/assistant context pair
  // so it stays at a deterministic prefix position across turns without role-alternation errors
  // and without duplicating into system instructions or per-turn user messages.
  const preHistoryMessages = lockedSectionContent
    ? [
        { role: 'user', content: lockedSectionContent },
        {
          role: 'assistant',
          content: 'Understood. I have loaded the locked chapter context and will prioritize it across turns.',
        },
      ]
    : [];

  return [
    { role: 'system', content: systemPrompt },
    ...preHistoryMessages,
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
