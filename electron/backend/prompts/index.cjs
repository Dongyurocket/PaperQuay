'use strict';

const { PROMPT_VERSIONS, SUMMARY_PROMPT_VERSION } = require('../../../src/shared/promptVersions.cjs');
const qaPrompt = require('./qaPrompt.cjs');
const summaryPrompt = require('./summaryPrompt.cjs');
const translationPrompt = require('./translationPrompt.cjs');
const noteDistillPrompt = require('./noteDistillPrompt.cjs');
const noteDistillChunking = require('./noteDistillChunking.cjs');
const tokenBudget = require('./tokenBudget.cjs');
const metadataPrompt = require('./metadataPrompt.cjs');
const blockReparsePrompt = require('./blockReparsePrompt.cjs');
const queryRewritePrompt = require('./queryRewritePrompt.cjs');
const jsonHelpers = require('./jsonHelpers.cjs');

const PROMPT_REGISTRY = Object.freeze({
  qa: {
    id: 'qa',
    version: PROMPT_VERSIONS.qa,
    buildSystemPrompt: (options) => (
      options?.answerRenderMode === 'html'
        ? qaPrompt.buildHtmlVisualQaPrompt(options)
        : qaPrompt.buildMarkdownQaPrompt(options)
    ),
    buildMessages: qaPrompt.buildQaMessages,
  },
  summary: {
    id: 'summary',
    version: SUMMARY_PROMPT_VERSION,
    buildSystemPrompt: summaryPrompt.buildPaperSummaryPrompt,
    trimInput: summaryPrompt.trimSummaryDocumentForContextWindow,
    parseResponse: summaryPrompt.parseAndNormalizeSummaryResponse,
  },
  translation: {
    id: 'translation',
    version: PROMPT_VERSIONS.translation,
    buildSinglePrompt: translationPrompt.buildAcademicTranslationPrompt,
    buildTitlePrompt: translationPrompt.buildTitleTranslationPrompt,
    buildBatchPrompt: translationPrompt.buildBatchTranslationPrompt,
    parseBatchResponse: translationPrompt.parseTranslationBatchOutput,
  },
  noteDistill: {
    id: 'noteDistill',
    version: PROMPT_VERSIONS.noteDistill,
    buildSystemPrompt: noteDistillPrompt.buildNoteDistillPrompt,
    buildMapPrompt: noteDistillPrompt.buildNoteDistillMapPrompt,
    buildReducePrompt: noteDistillPrompt.buildNoteDistillReducePrompt,
    parseResponse: noteDistillPrompt.parseNoteDistillResponse,
  },
  metadata: {
    id: 'metadata',
    version: PROMPT_VERSIONS.metadata,
    buildSystemPrompt: metadataPrompt.buildMetadataExtractionPrompt,
    parseResponse: metadataPrompt.normalizeExtractedMetadata,
  },
  blockReparse: {
    id: 'blockReparse',
    version: PROMPT_VERSIONS.blockReparse,
    buildSystemPrompt: blockReparsePrompt.buildBlockReparseSystemPrompt,
    buildUserContent: blockReparsePrompt.buildBlockReparseUserContent,
    sanitizeResponse: blockReparsePrompt.sanitizeAiReparsedOutput,
  },
  queryRewrite: {
    id: 'queryRewrite',
    version: PROMPT_VERSIONS.queryRewrite,
    buildSystemPrompt: queryRewritePrompt.buildQueryRewriteSystemPrompt,
  },
});

module.exports = {
  PROMPT_REGISTRY,
  PROMPT_VERSIONS,
  SUMMARY_PROMPT_VERSION,
  ...jsonHelpers,
  ...qaPrompt,
  ...summaryPrompt,
  ...translationPrompt,
  ...noteDistillPrompt,
  ...noteDistillChunking,
  ...tokenBudget,
  ...metadataPrompt,
  ...blockReparsePrompt,
  ...queryRewritePrompt,
};
