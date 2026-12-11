'use strict';

const { canonicalPaperId } = require('../../../src/shared/paperIdentity.cjs');
const { boundedInt } = require('./shared.cjs');

/**
 * Lightweight multi-paper projection. Each item keeps the stable getPaperBrief
 * shape while applying the smaller Batch 2 defaults and preserving input order.
 *
 * @param {any} service
 * @param {Record<string, any>} [options]
 */
function getPapersBrief(service, {
  paperIds = [],
  includeOutline = true,
  outlineLimit = 15,
  outlineMaxDepth = 2,
  includeAiSummary = false,
  includeAnnotations = false,
  annotationLimit = 5,
  referenceLimit = 5,
} = {}) {
  if (!Array.isArray(paperIds)) throw new Error('paperIds must be an array');
  const ids = [];
  const seen = new Set();
  for (const value of paperIds) {
    const id = canonicalPaperId(value);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  if (ids.length < 1 || ids.length > 20) throw new Error('paperIds must contain 1 to 20 valid, unique paper IDs');
  const safeOutlineLimit = boundedInt(outlineLimit, 15, 1, 50);
  const safeDepth = boundedInt(outlineMaxDepth, 2, 1, 6);
  const safeAnnotationLimit = boundedInt(annotationLimit, 5, 0, 20);
  const safeReferenceLimit = boundedInt(referenceLimit, 5, 0, 50);
  const papers = [];
  const missingPaperIds = [];
  for (const id of ids) {
    try {
      const brief = service.getPaperBrief({
        paperId: id,
        includeOutline: includeOutline !== false,
        outlineLimit: safeOutlineLimit,
        outlineMaxDepth: safeDepth,
        includeAiSummary: includeAiSummary === true,
        includeAnnotations: includeAnnotations === true && safeAnnotationLimit > 0,
        annotationLimit: Math.max(1, safeAnnotationLimit),
        referenceLimit: Math.max(1, safeReferenceLimit),
      });
      if (safeAnnotationLimit === 0) delete brief.annotations;
      if (safeReferenceLimit === 0) {
        brief.references = { total: brief.references?.total ?? 0, items: [] };
      } else if (Array.isArray(brief.references?.items)) {
        brief.references.items = brief.references.items.slice(0, safeReferenceLimit);
      }
      papers.push(brief);
    } catch (error) {
      if (/does not exist|not found/i.test(String(error?.message || ''))) {
        missingPaperIds.push(id);
        continue;
      }
      throw error;
    }
  }
  return { papers, count: papers.length, missingPaperIds };
}

module.exports = { getPapersBrief };
