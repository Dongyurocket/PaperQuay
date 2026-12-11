'use strict';

/**
 * Determine how strongly a result can be located in the source document.
 * This is deliberately structural and deterministic; it does not claim that
 * the returned text semantically supports a user assertion.
 *
 * @param {{
 *   paperId?: unknown;
 *   pageNumber?: unknown;
 *   pageIndex?: unknown;
 *   blockId?: unknown;
 *   chunkId?: unknown;
 *   sectionTitle?: unknown;
 *   fallbackOnly?: unknown;
 * }} item
 * @returns {'page-grounded'|'structure-grounded'|'source-limited'}
 */
function computeLocatorState({
  paperId,
  pageNumber,
  pageIndex,
  blockId,
  chunkId,
  sectionTitle,
  fallbackOnly = false,
} = {}) {
  const hasPaper = typeof paperId === 'string' && paperId.trim().length > 0;
  const hasPageNumber = typeof pageNumber === 'number'
    && Number.isSafeInteger(pageNumber) && pageNumber >= 1;
  const hasPageIndex = typeof pageIndex === 'number'
    && Number.isSafeInteger(pageIndex) && pageIndex >= 0;
  if (hasPaper && (hasPageNumber || hasPageIndex) && fallbackOnly !== true) {
    return 'page-grounded';
  }

  const hasStructureAnchor = [blockId, chunkId, sectionTitle].some((value) => (
    typeof value === 'string' && value.trim().length > 0
  ));
  return hasStructureAnchor ? 'structure-grounded' : 'source-limited';
}

/**
 * Aggregate the strongest locator state represented by a collection.
 *
 * @param {Array<Record<string, unknown>>|null|undefined} items
 * @returns {'page-grounded'|'structure-grounded'|'source-limited'}
 */
function aggregateLocatorState(items) {
  const states = Array.isArray(items)
    ? items.map((item) => item?.locatorState || computeLocatorState(item || {}))
    : [];
  if (states.includes('page-grounded')) return 'page-grounded';
  if (states.includes('structure-grounded')) return 'structure-grounded';
  return 'source-limited';
}

module.exports = {
  aggregateLocatorState,
  computeLocatorState,
};
