'use strict';

/**
 * Built-in prompt versions shared between Electron main process and renderer caches.
 * Bumping SUMMARY_PROMPT_VERSION invalidates stale overview caches cleanly.
 */
const PROMPT_VERSIONS = Object.freeze({
  qa: 'qa-prompt-v2',
  summary: 'summary-prompt-v5',
  translation: 'translation-prompt-v2',
  noteDistill: 'note-distill-prompt-v2',
  metadata: 'metadata-prompt-v2',
  blockReparse: 'block-reparse-v2',
  queryRewrite: 'query-rewrite-v1',
});

const SUMMARY_PROMPT_VERSION = PROMPT_VERSIONS.summary;

module.exports = {
  PROMPT_VERSIONS,
  SUMMARY_PROMPT_VERSION,
};
