'use strict';

const { PROMPT_VERSIONS } = require('../../../src/shared/promptVersions.cjs');

const QUERY_REWRITE_PROMPT_VERSION = PROMPT_VERSIONS.queryRewrite;

function buildQueryRewriteSystemPrompt() {
  return [
    'You rewrite a follow-up question in an academic paper Q&A session into a single concise, self-contained retrieval query.',
    'Resolve pronouns and ellipses using the recent conversation, keep exact technical terms, symbols, equation/table references, and the user language.',
    'Output ONLY the rewritten search query with no explanation or quotes.',
  ].join(' ');
}

module.exports = {
  QUERY_REWRITE_PROMPT_VERSION,
  buildQueryRewriteSystemPrompt,
};
