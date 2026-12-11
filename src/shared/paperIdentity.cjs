'use strict';

const NATIVE_LIBRARY_PREFIX = 'native-library:';

/**
 * Strip the desktop reader `native-library:` workspace prefix while preserving
 * non-library namespaces (`standalone:...`, `zotero-local:...`, `global-notes`).
 *
 * @param {unknown} raw
 * @returns {string}
 */
function canonicalPaperId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.startsWith(NATIVE_LIBRARY_PREFIX)
    ? trimmed.slice(NATIVE_LIBRARY_PREFIX.length)
    : trimmed;
}

/**
 * Return equivalent stored paper/document keys for dual-matching queries
 * (both bare `<id>` and `native-library:<id>` for library papers).
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
function paperIdCandidates(raw) {
  if (typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const canonical = canonicalPaperId(trimmed);
  if (!canonical) return [];
  if (canonical.includes(':') || canonical === 'global-notes') {
    return trimmed === canonical ? [canonical] : [canonical, trimmed];
  }
  const prefixed = `${NATIVE_LIBRARY_PREFIX}${canonical}`;
  return [canonical, prefixed];
}

/**
 * Compare two paper or workspace IDs after canonicalization.
 *
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
function isSamePaperId(left, right) {
  const a = canonicalPaperId(left);
  const b = canonicalPaperId(right);
  return Boolean(a && b && a === b);
}

module.exports = {
  NATIVE_LIBRARY_PREFIX,
  canonicalPaperId,
  paperIdCandidates,
  isSamePaperId,
};
