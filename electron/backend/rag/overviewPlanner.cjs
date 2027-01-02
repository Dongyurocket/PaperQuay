'use strict';

/**
 * Deterministic long-document overview card synthesis planner (Module 7 Layer 2).
 *
 * Pure Node CJS — zero `electron` imports, zero I/O, byte-identical deterministic output.
 *
 * Decouples raw navigable outline nodes (`rag_nodes`) from the synthesis units scheduled
 * for LLM summarization (`OverviewSynthesisPlan`), shared identically between pre-flight
 * estimation (`estimateDocumentOverview`) and execution (`generateDocumentOverview`).
 */

const crypto = require('node:crypto');
const { classifySectionSubRole } = require('../../../src/shared/longDocOutline.cjs');
const {
  formatNodePageRange,
  normalizeOverviewDocType,
  resolveNodeOneBasedPages,
} = require('../prompts/summaryPrompt.cjs');

const OVERVIEW_PLANNER_VERSION = 'v1';
const DOC_OVERVIEW_EXCLUDED_SUBROLES = new Set([
  'toc_echo',
  'formula_sheet',
  'exercises',
  'cover_copyright',
  'marketing_front',
]);
const OVERVIEW_GRANULARITIES = Object.freeze(['compact', 'standard', 'detailed']);
const DEFAULT_OVERVIEW_GRANULARITY = 'standard';
const SUBTREE_COLLAPSE_TOKEN_BUDGET = 4500;
const MICRO_LEAF_TOKEN_THRESHOLD = 180;
const SINGLE_CHILD_DIRECT_TOKEN_THRESHOLD = 120;
const DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET = 12000;

const BOILERPLATE_MAX_TOKEN_THRESHOLD = 450;
const OVERSIZED_BOOK_ELIGIBLE_NODE_THRESHOLD = 150;
const FALLBACK_TOKENS_PER_CHUNK = 350;
const DEFAULT_MAX_LEAF_INPUT_TOKENS = 6000;
const ESTIMATED_CHAPTER_CARD_DOC_TOKENS = 420;
const ESTIMATED_CHILD_SUMMARY_INPUT_TOKENS = 380;
const DEFAULT_EXCLUDED_ROLES = Object.freeze(['references', 'index']);

const BOILERPLATE_FILTERABLE_KINDS = new Set([
  'acknowledgments',
  'funding',
  'declaration',
]);

const LEADING_SECTION_PREFIX_RE = /^(?:(?:chapter|ch\.?|section|sec\.?|part)\s+[0-9IVX]+[\s.:：\-–—]+|第\s*[一二三四五六七八九十百零0-9]+\s*[章节篇部][\s.:：\-–—]+|(?:\d{1,3}(?:\.\d{1,3})*(?:[.)、:：]|\s)+|[IVX]{1,6}[.)、:：]\s+|[A-Z][.)、:：]\s+))(?=\S)/i;

const GENERIC_CHILD_TITLE_RE = /^(?:pages?\s*\d+(?:\s*[-–—]\s*\d+)?|p\.?\s*\d+(?:\s*[-–—]\s*\d+)?|第\s*\d+\s*页|part\s*\d+|section\s*\d+|untitled|body|content|contents|text|document|main\s+text|正文|\d+)$/i;

const DECORATIVE_OUTLINE_EN_RE = /^(?:(?:chapter|section|book|part|brief|detailed|short)\s+)?(?:outline|contents|table\s+of\s+contents|tableofcontents|contents\s+at\s+a\s+glance)$|^(?:table\s+of\s+contents)$/i;
const DECORATIVE_OUTLINE_ZH_RE = /^(?:总|简明|详细|章节)?目录$|^(?:内容|本章)?提纲$/;

const ABSTRACT_EN_RE = /^(?:(?:structured|graphical|extended)\s+)?abstract$|^(?:executive|plain\s+language|lay)\s+summary$/i;
const ABSTRACT_ZH_RE = /^(?:中文|英文|内容)?摘要$|^内容提要$/;

const NOMENCLATURE_EN_RE = /^(?:nomenclature|notations?|symbols|abbreviations|acronyms|glossary|list\s+of\s+(?:symbols|notations?|abbreviations|acronyms|variables|terms|nomenclature)|symbols\s+and\s+(?:abbreviations|acronyms|notations?)|abbreviations\s+and\s+(?:acronyms|symbols)|notation\s+and\s+symbols)(?:\s*\((?:pages?\s*\d+[^)]*|part\s*\d+)\))?$/i;
const NOMENCLATURE_ZH_RE = /^(?:主要)?(?:符号表|符号说明|缩略语表|缩略词表|术语表|专有名词表|变量表|变量说明)$/;

const ACKNOWLEDGMENTS_EN_RE = /^(?:acknowledg(?:e)?ments?(?:\s+and\s+funding)?)$/i;
const ACKNOWLEDGMENTS_ZH_RE = /^(?:致谢|鸣谢|感谢|后记与致谢)$/;

const FUNDING_EN_RE = /^(?:funding(?:\s+(?:information|statement|sources?|acknowledg(?:e)?ments?|support|declarations?))?|financial\s+(?:support|disclosures?|acknowledg(?:e)?ments?)|grant\s+(?:information|support)|sources?\s+of\s+funding|role\s+of\s+(?:the\s+)?funding\s+source)$/i;
const FUNDING_ZH_RE = /^(?:基金项目|资助项目|资助说明|基金资助|经费来源)$/;

const DECLARATION_EN_RE = /^(?:declarations?(?:\s+of\s+(?:competing\s+interests?|conflicting\s+interests?|interests?|conflicts?\s+of\s+interest|originality|authorship|generative\s+ai(?:\s+and\s+ai-assisted\s+technologies)?|ethics|funding))?|competing\s+interests?(?:\s+statement)?|conflicts?\s+of\s+interest(?:\s+(?:statement|declaration))?|conflicting\s+interests?|data\s+availability(?:\s+statement)?|code\s+availability(?:\s+statement)?|data\s+and\s+(?:code|materials?)\s+availability(?:\s+statement)?|availability\s+of\s+data(?:\s+and\s+(?:materials?|code))?|author(?:'s|s')?\s+contributions?(?:\s+statement)?|credit\s+authorship\s+contribution\s+statement|ethics\s+(?:statement|approval|declarations?|approval\s+and\s+consent\s+to\s+participate)|ethical\s+(?:statement|approval|declarations?|considerations)|consent\s+(?:for\s+publication|to\s+participate)|statement\s+of\s+originality|copyright(?:\s+(?:notice|statement|page|and\s+permissions?))?|publisher(?:'s)?\s+note|open\s+access(?:\s+statement)?|informed\s+consent(?:\s+statement)?|institutional\s+review\s+board\s+statement)$/i;
const DECLARATION_ZH_RE = /^(?:(?:学位论文)?独创性声明|原创性声明|(?:学位论文)?版权(?:使用)?(?:声明|授权书)|授权声明|利益冲突(?:声明)?|作者贡献(?:声明)?|伦理(?:声明|审批)|(?:数据|代码|数据与代码)可用性(?:声明)?|开放获取声明|免责声明)$/;

/**
 * @param {unknown} value
 * @returns {string}
 */
function cleanString(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.trunc(num);
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toNonNegativeInt(value) {
  const num = toFiniteInt(value);
  return num !== null && num >= 0 ? num : null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function sha256Hex(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Normalize an overview planning granularity string.
 * @param {unknown} value
 * @returns {'compact' | 'standard' | 'detailed'}
 */
function normalizeOverviewGranularity(value) {
  const normalized = cleanString(value).toLowerCase();
  if (normalized === 'compact' || normalized === 'standard' || normalized === 'detailed') {
    return normalized;
  }
  return DEFAULT_OVERVIEW_GRANULARITY;
}

/**
 * Collapse single-character spaced decorative titles such as `O U T L I N E`,
 * `C O N T E N T S`, `T A B L E  O F  C O N T E N T S`, or `目 录` / `致 谢`.
 * Leaves ordinary multi-letter words untouched.
 *
 * @param {string} title
 * @returns {string}
 */
function collapseSpacedDecorativeTitle(title) {
  const trimmed = cleanString(title).replace(/[:：]+$/, '').trim();
  if (!trimmed) return '';

  const tokens = trimmed.split(' ').filter(Boolean);
  if (tokens.length >= 3 && tokens.every((token) => /^[A-Za-z]$/.test(token))) {
    return tokens.join('');
  }
  if (tokens.length >= 2 && tokens.every((token) => /^[\u3400-\u9fff]$/.test(token))) {
    return tokens.join('');
  }
  return trimmed;
}

/**
 * Classify a node's semantic content kind for overview card filtering.
 *
 * Preserves `'abstract'` and `'nomenclature'`.
 * Matches `'decorative_outline'`, `'acknowledgments'`, `'funding'`, and `'declaration'`
 * strictly against full-heading patterns so substantive titles like
 * `"Outline of the Proposed Method"`, `"Funding Models for Research"`, or
 * `"Data Availability in Distributed Systems"` are NEVER misclassified (D22).
 *
 * @param {Record<string, any> | string | null | undefined} node
 * @returns {'abstract' | 'acknowledgments' | 'funding' | 'declaration' | 'nomenclature' | 'decorative_outline' | 'normal'}
 */
function classifyOverviewContentKind(node) {
  const rawTitle = cleanString(typeof node === 'string' ? node : node?.title);
  if (!rawTitle) return 'normal';

  const trimmed = rawTitle.replace(/[:：]+$/, '').trim();
  const collapsed = collapseSpacedDecorativeTitle(trimmed);
  const stripped = trimmed.replace(LEADING_SECTION_PREFIX_RE, '').replace(/[:：]+$/, '').trim();
  const collapsedStripped = collapseSpacedDecorativeTitle(stripped);

  const candidates = [];
  for (const candidate of [collapsed, trimmed, collapsedStripped, stripped]) {
    if (candidate && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }

  for (const text of candidates) {
    if (DECORATIVE_OUTLINE_EN_RE.test(text) || DECORATIVE_OUTLINE_ZH_RE.test(text)) {
      return 'decorative_outline';
    }
  }
  for (const text of candidates) {
    if (ABSTRACT_EN_RE.test(text) || ABSTRACT_ZH_RE.test(text)) {
      return 'abstract';
    }
  }
  for (const text of candidates) {
    if (NOMENCLATURE_EN_RE.test(text) || NOMENCLATURE_ZH_RE.test(text)) {
      return 'nomenclature';
    }
  }
  for (const text of candidates) {
    if (ACKNOWLEDGMENTS_EN_RE.test(text) || ACKNOWLEDGMENTS_ZH_RE.test(text)) {
      return 'acknowledgments';
    }
  }
  for (const text of candidates) {
    if (FUNDING_EN_RE.test(text) || FUNDING_ZH_RE.test(text)) {
      return 'funding';
    }
  }
  for (const text of candidates) {
    if (DECLARATION_EN_RE.test(text) || DECLARATION_ZH_RE.test(text)) {
      return 'declaration';
    }
  }

  return 'normal';
}

/**
 * @param {string} title
 * @returns {boolean}
 */
function isGenericChildTitle(title) {
  const cleaned = cleanString(title);
  if (!cleaned) return true;
  return GENERIC_CHILD_TITLE_RE.test(cleaned);
}

/**
 * @param {unknown} excludeRoles
 * @returns {string[]}
 */
function normalizeExcludedRoleList(excludeRoles) {
  const list = Array.isArray(excludeRoles) ? excludeRoles : DEFAULT_EXCLUDED_ROLES;
  const set = new Set(
    list
      .map((item) => cleanString(item).toLowerCase())
      .filter(Boolean),
  );
  return [...set].sort();
}

/**
 * @param {string[]} ids
 * @returns {string[]}
 */
function dedupeIds(ids) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const id of ids) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Merge 1-based page bounds across multiple descriptors.
 * @param {Array<{ pageStart?: number | null; pageEnd?: number | null }>} items
 * @returns {{
 *   pageStart: number | null;
 *   pageEnd: number | null;
 *   pageNumber: number | null;
 *   pageStartIndex: number | null;
 *   pageEndIndex: number | null;
 *   pageRange: string;
 * }}
 */
function mergeOneBasedPageBounds(items) {
  /** @type {number | null} */
  let minStart = null;
  /** @type {number | null} */
  let maxEnd = null;

  for (const item of items) {
    const start = toNonNegativeInt(item?.pageStart);
    const end = toNonNegativeInt(item?.pageEnd);
    if (start !== null && start >= 1) {
      if (minStart === null || start < minStart) minStart = start;
      const effectiveEnd = end !== null && end >= start ? end : start;
      if (maxEnd === null || effectiveEnd > maxEnd) maxEnd = effectiveEnd;
    }
  }

  if (minStart === null) {
    return {
      pageStart: null,
      pageEnd: null,
      pageNumber: null,
      pageStartIndex: null,
      pageEndIndex: null,
      pageRange: '',
    };
  }

  const resolvedEnd = maxEnd !== null && maxEnd >= minStart ? maxEnd : minStart;
  return {
    pageStart: minStart,
    pageEnd: resolvedEnd,
    pageNumber: minStart,
    pageStartIndex: minStart - 1,
    pageEndIndex: resolvedEnd - 1,
    pageRange: resolvedEnd > minStart ? `pp. ${minStart}-${resolvedEnd}` : `p. ${minStart}`,
  };
}

/**
 * Shift depth of a planned unit and all its planned descendants.
 * @param {Record<string, any>} unit
 * @param {number} delta
 */
function shiftUnitDepth(unit, delta) {
  if (!delta) return;
  unit.depth = Math.max(1, unit.depth + delta);
  if (Array.isArray(unit.childUnits)) {
    for (const child of unit.childUnits) {
      shiftUnitDepth(child, delta);
    }
  }
}

/**
 * Compute deterministic leaf input token estimate clamped to `[0, maxLeafInputTokens]`.
 * @param {number} rawTokens
 * @param {number} chunkCount
 * @param {boolean} hasUnknownTokens
 * @param {number} maxLeafInputTokens
 * @returns {number}
 */
function computeEstimatedLeafInputTokens(rawTokens, chunkCount, hasUnknownTokens, maxLeafInputTokens) {
  if (rawTokens > 0) {
    return Math.min(maxLeafInputTokens, Math.max(1, Math.trunc(rawTokens)));
  }
  if (chunkCount > 0) {
    return Math.min(maxLeafInputTokens, Math.trunc(chunkCount) * FALLBACK_TOKENS_PER_CHUNK);
  }
  if (hasUnknownTokens) {
    return Math.min(maxLeafInputTokens, FALLBACK_TOKENS_PER_CHUNK);
  }
  return 0;
}

/**
 * Determine whether a node should be filtered out as short boilerplate in `compact` or `standard`.
 * @param {'abstract' | 'acknowledgments' | 'funding' | 'declaration' | 'nomenclature' | 'decorative_outline' | 'normal'} contentKind
 * @param {number} tokenEstimate
 * @param {'compact' | 'standard' | 'detailed'} granularity
 * @returns {boolean}
 */
function shouldFilterBoilerplateNode(contentKind, tokenEstimate, granularity) {
  if (granularity === 'detailed') return false;
  if (contentKind === 'decorative_outline') return true;
  if (BOILERPLATE_FILTERABLE_KINDS.has(contentKind)) {
    return tokenEstimate <= BOILERPLATE_MAX_TOKEN_THRESHOLD;
  }
  return false;
}

/**
 * Check whether two leaf units are semantically compatible for sibling micro-leaf merging.
 * @param {Record<string, any>} left
 * @param {Record<string, any>} right
 * @returns {boolean}
 */
function areLeafSiblingsMergeCompatible(left, right) {
  if (!left || !right) return false;
  if (left.readMode === 'children_synthesis' || right.readMode === 'children_synthesis') return false;
  if (left.role !== right.role) return false;
  if (left.contentKind !== right.contentKind) return false;
  if (left.contentKind === 'abstract' || left.contentKind === 'nomenclature') return false;
  return true;
}

/**
 * Build a deterministic overview synthesis plan from raw outline nodes.
 *
 * @param {{
 *   nodes?: Array<Record<string, any>>;
 *   granularity?: string;
 *   docType?: string;
 *   excludeRoles?: string[];
 *   sourceSignature?: string;
 *   structureFingerprint?: string;
 *   pageCount?: number;
 *   zeroBasedPages?: boolean;
 *   subtreeCollapseBudget?: number;
 *   microLeafThreshold?: number;
 *   maxLeafInputTokens?: number;
 *   maxDocumentOverviewInputTokens?: number;
 * }} [options]
 */
function buildOverviewSynthesisPlan(options = {}) {
  const granularity = normalizeOverviewGranularity(options?.granularity);
  const docType = normalizeOverviewDocType(options?.docType);
  const sortedExcludedRoles = normalizeExcludedRoleList(options?.excludeRoles);
  const excludedRoleSet = new Set(sortedExcludedRoles);
  const sourceSignature = cleanString(options?.sourceSignature);
  const structureFingerprint = cleanString(options?.structureFingerprint);
  const zeroBasedPages = options?.zeroBasedPages === true;

  const subtreeCollapseBudget = Math.max(
    1,
    toFiniteInt(options?.subtreeCollapseBudget) ?? SUBTREE_COLLAPSE_TOKEN_BUDGET,
  );
  const microLeafThreshold = Math.max(
    1,
    toFiniteInt(options?.microLeafThreshold) ?? MICRO_LEAF_TOKEN_THRESHOLD,
  );
  const maxLeafInputTokens = Math.max(
    256,
    toFiniteInt(options?.maxLeafInputTokens) ?? DEFAULT_MAX_LEAF_INPUT_TOKENS,
  );
  const maxDocumentOverviewInputTokens = Math.max(
    840,
    toFiniteInt(options?.maxDocumentOverviewInputTokens) ?? DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET,
  );

  // ---- Phase 0: Normalize raw nodes & build cycle-safe raw tree ----
  const rawInput = Array.isArray(options?.nodes) ? options.nodes : [];
  /** @type {Array<Record<string, any>>} */
  const rawNodes = [];
  /** @type {Set<string>} */
  const seenRawIds = new Set();

  for (let i = 0; i < rawInput.length; i += 1) {
    const item = rawInput[i];
    if (!item || typeof item !== 'object') continue;
    const nodeId = cleanString(item.nodeId);
    if (!nodeId || seenRawIds.has(nodeId)) continue;
    seenRawIds.add(nodeId);

    const resolvedPages = resolveNodeOneBasedPages(item, { zeroBased: zeroBasedPages });
    const explicitChunkCount = toNonNegativeInt(item.chunkCount);
    const explicitTokenEstimate = toNonNegativeInt(item.tokenEstimate);
    const role = cleanString(item.role).toLowerCase() || 'body';
    const title = cleanString(item.title);
    const contentKind = classifyOverviewContentKind(item);

    rawNodes.push({
      nodeId,
      parentNodeId: cleanString(item.parentNodeId) || null,
      depth: Math.max(1, toFiniteInt(item.depth) ?? 1),
      ordinal: toFiniteInt(item.ordinal) ?? i,
      title,
      role,
      contentKind,
      sectionPath: item.sectionPath,
      pageStart: resolvedPages?.pageStart ?? null,
      pageEnd: resolvedPages?.pageEnd ?? null,
      pageNumber: resolvedPages?.pageNumber ?? null,
      pageStartIndex: resolvedPages?.pageIndex ?? null,
      pageEndIndex: resolvedPages?.pageEndIndex ?? null,
      pageRange: resolvedPages
        ? (resolvedPages.pageEnd > resolvedPages.pageStart
          ? `pp. ${resolvedPages.pageStart}-${resolvedPages.pageEnd}`
          : `p. ${resolvedPages.pageStart}`)
        : formatNodePageRange(item, { zeroBased: zeroBasedPages }),
      hasExplicitChunkCount: explicitChunkCount !== null,
      rawChunkCount: explicitChunkCount,
      hasExplicitTokenEstimate: explicitTokenEstimate !== null,
      rawTokenEstimate: explicitTokenEstimate,
      raw: item,
      rawChildren: /** @type {Array<Record<string, any>>} */ ([]),
      // Computed fields:
      directTokens: 0,
      directChunkCount: 0,
      hasUnknownOwnTokens: false,
      excludedReason: /** @type {'role' | 'empty' | 'filtered_content' | null} */ (null),
      hasExcludedDescendant: false,
      eligibleChildrenSlots: /** @type {Array<{ type: 'node'; node: Record<string, any> } | { type: 'barrier' }>} */ ([]),
      eligibleChildren: /** @type {Array<Record<string, any>>} */ ([]),
      eligibleSubtreeTokens: 0,
      eligibleSubtreeChunks: 0,
      hasUnknownSubtreeTokens: false,
    });
  }

  rawNodes.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    if (left.depth !== right.depth) return left.depth - right.depth;
    return left.nodeId.localeCompare(right.nodeId);
  });

  /** @type {Map<string, Record<string, any>>} */
  const rawById = new Map(rawNodes.map((n) => [n.nodeId, n]));
  /** @type {Array<Record<string, any>>} */
  const rawRoots = [];

  // Cycle-safe raw parent-child linking.
  for (const node of rawNodes) {
    let parentId = node.parentNodeId;
    if (!parentId || parentId === node.nodeId || !rawById.has(parentId)) {
      node.parentNodeId = null;
      rawRoots.push(node);
      continue;
    }
    // Check for cycle back to `node.nodeId`.
    let cursor = parentId;
    let cyclic = false;
    const guard = new Set([node.nodeId]);
    while (cursor) {
      if (guard.has(cursor)) {
        cyclic = true;
        break;
      }
      guard.add(cursor);
      const ancestor = rawById.get(cursor);
      cursor = ancestor?.parentNodeId ?? null;
    }
    if (cyclic) {
      node.parentNodeId = null;
      rawRoots.push(node);
    } else {
      rawById.get(parentId).rawChildren.push(node);
    }
  }

  const rawNodeCount = rawNodes.length;

  // Determine 0-based firstBodyPage and maxPageCount for deterministic Tier 5 subRole classification.
  /** @type {number | null} */
  let firstBodyPage = null;
  let inferredPageCount = 0;
  for (const node of rawNodes) {
    if (node.pageEnd !== null && node.pageEnd > inferredPageCount) {
      inferredPageCount = node.pageEnd;
    }
    if (node.role === 'body' && node.pageStartIndex !== null) {
      if (firstBodyPage === null || node.pageStartIndex < firstBodyPage) {
        firstBodyPage = node.pageStartIndex;
      }
    }
  }
  const effectivePageCount = Math.max(
    inferredPageCount,
    toNonNegativeInt(options?.pageCount) ?? 0,
  );
  for (const node of rawNodes) {
    node.subRole = classifySectionSubRole(
      {
        title: node.title,
        sectionPath: node.sectionPath,
        role: node.role,
        pageStart: node.pageStartIndex,
        tokenEstimate: node.rawTokenEstimate,
      },
      {
        firstBodyPage,
        pageCount: effectivePageCount > 0 ? effectivePageCount : null,
      },
    );
  }

  // ---- Step D (Part 1): Compute directTokens & directChunkCount from original raw tree ----
  // `longDocOutline.cjs` rolls up child `tokenEstimate` & `chunkCount` into parent nodes.
  // Always subtract ALL original direct children's raw values so we never double-count.
  for (const node of rawNodes) {
    const rawChildren = node.rawChildren;
    const sumRawChildTokens = rawChildren.reduce(
      (sum, child) => sum + (child.hasExplicitTokenEstimate ? child.rawTokenEstimate : 0),
      0,
    );
    const sumRawChildChunks = rawChildren.reduce(
      (sum, child) => sum + (child.hasExplicitChunkCount ? child.rawChunkCount : 0),
      0,
    );

    if (node.hasExplicitTokenEstimate) {
      node.directTokens = Math.max(0, node.rawTokenEstimate - sumRawChildTokens);
      node.hasUnknownOwnTokens = false;
    } else if (node.hasExplicitChunkCount) {
      const directChunks = Math.max(0, node.rawChunkCount - sumRawChildChunks);
      node.directTokens = directChunks * FALLBACK_TOKENS_PER_CHUNK;
      node.hasUnknownOwnTokens = false;
    } else {
      // Neither tokenEstimate nor chunkCount supplied (e.g. minimal mock node).
      node.directTokens = rawChildren.length === 0 ? FALLBACK_TOKENS_PER_CHUNK : 0;
      node.hasUnknownOwnTokens = rawChildren.length === 0;
    }

    if (node.hasExplicitChunkCount) {
      node.directChunkCount = Math.max(0, node.rawChunkCount - sumRawChildChunks);
    } else {
      node.directChunkCount = rawChildren.length === 0 ? 1 : 0;
    }
  }

  // ---- Steps A, B, C & E: Post-order exclusion, empty detection, boilerplate filtering,
  //      eligible subtree aggregation, and excluded-descendant tracking ----
  let excludedNoiseNodeCount = 0;
  let emptySkippedNodeCount = 0;
  let filteredContentCount = 0;
  /** @type {string[]} */
  const filteredNodeIds = [];

  /**
   * Bottom-up analysis of raw node `node`.
   * Returns `{ eligibleNodes, containsExcludedContent }` where `eligibleNodes` are the
   * eligible roots emerging from `node`'s subtree (either `[node]` or promoted descendants
   * if `node` itself was excluded/filtered).
   *
   * @param {Record<string, any>} node
   * @returns {{
   *   slots: Array<{ type: 'node'; node: Record<string, any> } | { type: 'barrier' }>;
   *   containsExcludedContent: boolean;
   *   hasAnyRawChunksOrContent: boolean;
   * }}
   */
  function analyzeRawSubtree(node) {
    /** @type {Array<{ type: 'node'; node: Record<string, any> } | { type: 'barrier' }>} */
    const childSlots = [];
    let descendantHasExcludedContent = false;
    let descendantHasEligibleContent = false;

    for (const child of node.rawChildren) {
      const res = analyzeRawSubtree(child);
      if (res.containsExcludedContent) {
        descendantHasExcludedContent = true;
      }
      if (res.hasAnyRawChunksOrContent) {
        descendantHasEligibleContent = true;
      }
      if (res.slots.length === 0) {
        if (res.containsExcludedContent) {
          childSlots.push({ type: 'barrier' });
        }
      } else {
        if (child.excludedReason === 'role' || child.excludedReason === 'filtered_content') {
          childSlots.push({ type: 'barrier' });
          childSlots.push(...res.slots);
          childSlots.push({ type: 'barrier' });
        } else {
          childSlots.push(...res.slots);
        }
      }
    }

    const eligibleChildren = childSlots
      .filter((slot) => slot.type === 'node')
      .map((slot) => /** @type {{ type: 'node'; node: Record<string, any> }} */ (slot).node);

    node.eligibleChildrenSlots = childSlots;
    node.eligibleChildren = eligibleChildren;
    node.hasExcludedDescendant = descendantHasExcludedContent;

    // Eligible subtree token/chunk totals (strictly direct + eligible children, zero double-count).
    const childEligibleTokens = eligibleChildren.reduce((sum, c) => sum + c.eligibleSubtreeTokens, 0);
    const childEligibleChunks = eligibleChildren.reduce((sum, c) => sum + c.eligibleSubtreeChunks, 0);
    const childUnknownTokens = eligibleChildren.some((c) => c.hasUnknownSubtreeTokens);

    node.eligibleSubtreeTokens = node.directTokens + childEligibleTokens;
    node.eligibleSubtreeChunks = node.directChunkCount + childEligibleChunks;
    node.hasUnknownSubtreeTokens = node.hasUnknownOwnTokens || childUnknownTokens;

    // Step A: Role exclusion (`references`, `index`, etc.).
    if (excludedRoleSet.has(node.role)) {
      node.excludedReason = 'role';
      excludedNoiseNodeCount += 1;
      return {
        slots: childSlots,
        containsExcludedContent: true,
        hasAnyRawChunksOrContent: false,
      };
    }

    // Step B: Empty zero-chunk node detection.
    // Only treat a node as empty zero-chunk when chunkCount is explicitly 0 (or all chunks
    // belonged to excluded descendants leaving 0 direct chunks & 0 eligible children)
    // AND tokenEstimate is null/0 (and no eligible descendant carries content).
    const ownExplicitZeroChunk =
      node.hasExplicitChunkCount
      && node.directChunkCount === 0
      && node.directTokens === 0;
    const rawExplicitZeroChunk =
      node.hasExplicitChunkCount
      && node.rawChunkCount === 0
      && (node.rawTokenEstimate === null || node.rawTokenEstimate === 0);

    const hasNoEligibleDescendants = eligibleChildren.length === 0;
    const isEmptyZeroChunk =
      hasNoEligibleDescendants
      && !node.hasUnknownOwnTokens
      && (
        (rawExplicitZeroChunk && !descendantHasEligibleContent)
        || (ownExplicitZeroChunk && node.rawChildren.length > 0 && !descendantHasEligibleContent)
      );

    if (isEmptyZeroChunk) {
      node.excludedReason = 'empty';
      emptySkippedNodeCount += 1;
      return {
        slots: [],
        containsExcludedContent: descendantHasExcludedContent,
        hasAnyRawChunksOrContent: false,
      };
    }

    // Step C: Short boilerplate contentKind filtering in 'compact' / 'standard' only.
    // Preserves 'abstract' and 'nomenclature' always; preserves everything in 'detailed'.
    const boilerplateCheckTokens = node.hasExplicitTokenEstimate
      ? Math.min(node.rawTokenEstimate, node.eligibleSubtreeTokens || node.rawTokenEstimate)
      : node.eligibleSubtreeTokens;

    if (shouldFilterBoilerplateNode(node.contentKind, boilerplateCheckTokens, granularity)) {
      node.excludedReason = 'filtered_content';
      filteredContentCount += 1;
      filteredNodeIds.push(node.nodeId);
      return {
        slots: childSlots,
        containsExcludedContent: true,
        hasAnyRawChunksOrContent: false,
      };
    }

    return {
      slots: [{ type: 'node', node }],
      containsExcludedContent: descendantHasExcludedContent,
      hasAnyRawChunksOrContent: true,
    };
  }

  /** @type {Array<Record<string, any>>} */
  const eligibleRoots = [];
  for (const root of rawRoots) {
    const res = analyzeRawSubtree(root);
    for (const slot of res.slots) {
      if (slot.type === 'node') {
        eligibleRoots.push(slot.node);
      }
    }
  }

  // Count total eligible nodes to detect oversized books (> 150 eligible nodes).
  let totalEligibleNodeCount = 0;
  /** @param {Record<string, any>} node */
  function countEligibleTree(node) {
    totalEligibleNodeCount += 1;
    for (const child of node.eligibleChildren) {
      countEligibleTree(child);
    }
  }
  for (const root of eligibleRoots) {
    countEligibleTree(root);
  }
  const isOversizedBook = totalEligibleNodeCount > OVERSIZED_BOOK_ELIGIBLE_NODE_THRESHOLD;

  /**
   * Collect all eligible descendant node objects of `node` in deterministic pre-order.
   * @param {Record<string, any>} node
   * @returns {Array<Record<string, any>>}
   */
  function collectEligibleDescendants(node) {
    /** @type {Array<Record<string, any>>} */
    const list = [];
    /** @param {Record<string, any>} current */
    const walk = (current) => {
      for (const child of current.eligibleChildren) {
        list.push(child);
        walk(child);
      }
    };
    walk(node);
    return list;
  }

  /**
   * Merge a contiguous run of compatible leaf units when micro-leaves are present.
   * @param {Array<Record<string, any>>} run
   * @returns {Array<Record<string, any>>}
   */
  function mergeMicroLeafRun(run) {
    if (run.length <= 1) return run;

    /** @type {Array<{ units: Array<Record<string, any>>; tokens: number }>} */
    const groups = [];
    const packConsecutive = granularity === 'compact' || (granularity === 'standard' && isOversizedBook);
    const consecutivePackBudget = granularity === 'compact'
      ? subtreeCollapseBudget
      : Math.max(microLeafThreshold * 2, Math.floor(subtreeCollapseBudget * 0.55));

    for (const unit of run) {
      const unitTokens = unit.tokenEstimate > 0 ? unit.tokenEstimate : unit.estimatedInputTokens;
      const unitIsMicro = unitTokens < microLeafThreshold;
      const prev = groups.length > 0 ? groups[groups.length - 1] : null;

      if (prev) {
        const prevIsMicro = prev.tokens < microLeafThreshold;
        const microFits = (prevIsMicro || unitIsMicro) && (prev.tokens + unitTokens <= subtreeCollapseBudget);
        const packFits = packConsecutive && (prev.tokens + unitTokens <= consecutivePackBudget);
        if (microFits || packFits) {
          prev.units.push(unit);
          prev.tokens += unitTokens;
          continue;
        }
      }
      groups.push({ units: [unit], tokens: unitTokens });
    }

    return groups.map((group) => {
      if (group.units.length === 1) return group.units[0];

      const first = group.units[0];
      const includedNodeIds = dedupeIds(group.units.flatMap((u) => u.includedNodeIds));
      const absorbedNodeIds = includedNodeIds.filter((id) => id !== first.primaryNodeId);
      const passthroughFromNodeIds = dedupeIds(group.units.flatMap((u) => u.passthroughFromNodeIds));
      const totalTokens = group.units.reduce((sum, u) => sum + u.tokenEstimate, 0);
      const totalChunks = group.units.reduce((sum, u) => sum + u.chunkCount, 0);
      const anyUnknownTokens = group.units.some((u) => u.hasUnknownTokens);
      const pageBounds = mergeOneBasedPageBounds(group.units);
      const absorbedTitles = group.units
        .slice(1)
        .filter((u) => Boolean(u.title))
        .map((u) => ({
          nodeId: u.primaryNodeId,
          title: u.title,
          pageStart: u.pageStart ?? null,
          pageEnd: u.pageEnd ?? null,
          pageRange: u.pageRange || formatNodePageRange(u),
        }));

      return {
        unitId: first.primaryNodeId,
        primaryNodeId: first.primaryNodeId,
        includedNodeIds,
        absorbedNodeIds,
        passthroughFromNodeIds,
        absorbedTitles,
        inputKind: 'merged',
        readMode: 'selected_nodes',
        depth: first.depth,
        ordinal: first.ordinal,
        title: first.title,
        role: first.role,
        contentKind: first.contentKind,
        sectionPath: first.sectionPath,
        ...pageBounds,
        chunkCount: totalChunks,
        tokenEstimate: totalTokens,
        hasUnknownTokens: anyUnknownTokens,
        estimatedInputTokens: computeEstimatedLeafInputTokens(
          totalTokens,
          totalChunks,
          anyUnknownTokens,
          maxLeafInputTokens,
        ),
        sourceNode: first.sourceNode,
        childUnits: [],
      };
    });
  }

  /**
   * Apply sibling micro-leaf merging across planned child slots (respecting barriers
   * created by excluded/filtered siblings, synthesis parents, and role/contentKind boundaries).
   *
   * @param {Array<{ type: 'unit'; unit: Record<string, any> } | { type: 'barrier' }>} plannedSlots
   * @returns {Array<Record<string, any>>}
   */
  function mergePlannedSiblingSlots(plannedSlots) {
    /** @type {Array<Record<string, any>>} */
    const result = [];
    /** @type {Array<Record<string, any>>} */
    let currentRun = [];

    const flushRun = () => {
      if (currentRun.length === 0) return;
      result.push(...mergeMicroLeafRun(currentRun));
      currentRun = [];
    };

    for (const slot of plannedSlots) {
      if (slot.type === 'barrier') {
        flushRun();
        continue;
      }
      const unit = slot.unit;
      if (unit.readMode === 'children_synthesis') {
        flushRun();
        result.push(unit);
        continue;
      }
      if (currentRun.length > 0 && !areLeafSiblingsMergeCompatible(currentRun[currentRun.length - 1], unit)) {
        flushRun();
      }
      currentRun.push(unit);
    }

    flushRun();
    return result;
  }

  /**
   * Apply single-child redundant parent passthrough to a promoted child unit.
   *
   * @param {Record<string, any>} parentNode
   * @param {Record<string, any>} promoted
   * @returns {Record<string, any>}
   */
  function applyPassthroughPromotion(parentNode, promoted) {
    const nextPassthroughIds = dedupeIds([...(promoted.passthroughFromNodeIds || []), parentNode.nodeId]);
    const useParentTitle = isGenericChildTitle(promoted.title) && Boolean(parentNode.title) && !isGenericChildTitle(parentNode.title);
    const title = useParentTitle ? parentNode.title : promoted.title;

    if (promoted.readMode === 'children_synthesis') {
      return {
        ...promoted,
        title,
        passthroughFromNodeIds: nextPassthroughIds,
        wasPassthrough: true,
      };
    }

    // If parent carries small direct text (1..119 tokens), include parentNode.nodeId via
    // `selected_nodes` so those direct intro chunks are preserved without leaking excluded siblings.
    if (parentNode.directTokens > 0 && parentNode.directTokens + promoted.tokenEstimate <= maxLeafInputTokens) {
      const includedNodeIds = dedupeIds([parentNode.nodeId, ...promoted.includedNodeIds]);
      const absorbedNodeIds = includedNodeIds.filter((id) => id !== promoted.primaryNodeId);
      const tokenEstimate = parentNode.directTokens + promoted.tokenEstimate;
      const chunkCount = parentNode.directChunkCount + promoted.chunkCount;
      const pageBounds = mergeOneBasedPageBounds([parentNode, promoted]);
      return {
        ...promoted,
        title,
        includedNodeIds,
        absorbedNodeIds,
        passthroughFromNodeIds: nextPassthroughIds,
        wasPassthrough: true,
        inputKind: promoted.inputKind === 'merged' ? 'merged' : 'passthrough',
        readMode: 'selected_nodes',
        ...pageBounds,
        tokenEstimate,
        chunkCount,
        estimatedInputTokens: computeEstimatedLeafInputTokens(
          tokenEstimate,
          chunkCount,
          promoted.hasUnknownTokens,
          maxLeafInputTokens,
        ),
      };
    }

    return {
      ...promoted,
      title,
      passthroughFromNodeIds: nextPassthroughIds,
      wasPassthrough: true,
      inputKind: promoted.inputKind === 'merged' ? 'merged' : 'passthrough',
    };
  }

  /**
   * Recursively build planned unit(s) for an eligible node.
   *
   * @param {Record<string, any>} node
   * @param {number} targetDepth
   * @returns {Record<string, any>}
   */
  function planEligibleNode(node, targetDepth) {
    const eligibleChildren = node.eligibleChildren;

    // Leaf node (no eligible children).
    if (eligibleChildren.length === 0) {
      const pageBounds = mergeOneBasedPageBounds([node]);
      return {
        unitId: node.nodeId,
        primaryNodeId: node.nodeId,
        includedNodeIds: [node.nodeId],
        absorbedNodeIds: [],
        passthroughFromNodeIds: [],
        absorbedTitles: [],
        inputKind: 'leaf',
        readMode: node.hasExcludedDescendant ? 'direct_only' : 'subtree',
        depth: targetDepth,
        ordinal: node.ordinal,
        title: node.title,
        role: node.role,
        contentKind: node.contentKind,
        sectionPath: node.sectionPath,
        ...pageBounds,
        chunkCount: node.eligibleSubtreeChunks,
        tokenEstimate: node.eligibleSubtreeTokens,
        hasUnknownTokens: node.hasUnknownSubtreeTokens,
        estimatedInputTokens: computeEstimatedLeafInputTokens(
          node.eligibleSubtreeTokens,
          node.eligibleSubtreeChunks,
          node.hasUnknownSubtreeTokens,
          maxLeafInputTokens,
        ),
        sourceNode: node.raw,
        childUnits: [],
      };
    }

    // 'detailed': preserve full eligible hierarchy with zero collapsing or merging.
    if (granularity === 'detailed') {
      const childUnits = eligibleChildren.map((child) => planEligibleNode(child, targetDepth + 1));
      const pageBounds = mergeOneBasedPageBounds([node, ...childUnits]);
      const directBudget = node.directTokens > 0 ? Math.min(2000, node.directTokens) : 0;
      return {
        unitId: node.nodeId,
        primaryNodeId: node.nodeId,
        includedNodeIds: [node.nodeId],
        absorbedNodeIds: [],
        passthroughFromNodeIds: [],
        absorbedTitles: [],
        inputKind: 'synthesis',
        readMode: 'children_synthesis',
        depth: targetDepth,
        ordinal: node.ordinal,
        title: node.title,
        role: node.role,
        contentKind: node.contentKind,
        sectionPath: node.sectionPath,
        ...pageBounds,
        chunkCount: node.eligibleSubtreeChunks,
        tokenEstimate: node.eligibleSubtreeTokens,
        directTokens: node.directTokens,
        directChunkCount: node.directChunkCount,
        hasDirectText: node.directTokens > 0 || node.directChunkCount > 0,
        hasUnknownTokens: node.hasUnknownSubtreeTokens,
        estimatedInputTokens: Math.min(
          maxLeafInputTokens,
          childUnits.length * ESTIMATED_CHILD_SUMMARY_INPUT_TOKENS + directBudget,
        ),
        sourceNode: node.raw,
        childUnits,
      };
    }

    // ---- 'compact' and 'standard' planning ----

    // 1. Single-child redundant parent passthrough (when direct text < 120 tokens).
    if (eligibleChildren.length === 1 && node.directTokens < SINGLE_CHILD_DIRECT_TOKEN_THRESHOLD) {
      const promoted = planEligibleNode(eligibleChildren[0], targetDepth);
      return applyPassthroughPromotion(node, promoted);
    }

    // 2. Whole-subtree collapse (strictly gated by budget & zero excluded descendants).
    const subtreeTokens = node.eligibleSubtreeTokens;
    const subtreeWithinBudget = subtreeTokens <= subtreeCollapseBudget;
    const subtreeHasEligibleText = subtreeTokens > 0 || node.hasUnknownSubtreeTokens;
    const containsExcludedContent = node.hasExcludedDescendant;
    const hasDirectMicroLeaf = eligibleChildren.some(
      (child) => child.eligibleSubtreeTokens < microLeafThreshold,
    );
    const shouldCollapseStandardSubtree =
      (isOversizedBook && targetDepth >= 2) || targetDepth >= 3;

    const canCollapseWholeSubtree =
      subtreeWithinBudget
      && subtreeHasEligibleText
      && !containsExcludedContent
      && (
        granularity === 'compact'
        || hasDirectMicroLeaf
        || (granularity === 'standard' && shouldCollapseStandardSubtree)
      );

    if (canCollapseWholeSubtree) {
      const descendants = collectEligibleDescendants(node);
      const descendantIds = descendants.map((d) => d.nodeId);
      const includedNodeIds = [node.nodeId, ...descendantIds];
      const pageBounds = mergeOneBasedPageBounds([node, ...descendants]);
      const absorbedTitles = eligibleChildren
        .filter((c) => Boolean(c.title))
        .map((c) => ({
          nodeId: c.nodeId,
          title: c.title,
          pageStart: c.pageStart ?? null,
          pageEnd: c.pageEnd ?? null,
          pageRange: c.pageRange || formatNodePageRange(c),
        }));

      return {
        unitId: node.nodeId,
        primaryNodeId: node.nodeId,
        includedNodeIds,
        absorbedNodeIds: descendantIds,
        passthroughFromNodeIds: [],
        absorbedTitles,
        inputKind: 'merged',
        readMode: 'subtree',
        depth: targetDepth,
        ordinal: node.ordinal,
        title: node.title,
        role: node.role,
        contentKind: node.contentKind,
        sectionPath: node.sectionPath,
        ...pageBounds,
        chunkCount: node.eligibleSubtreeChunks,
        tokenEstimate: subtreeTokens,
        hasUnknownTokens: node.hasUnknownSubtreeTokens,
        estimatedInputTokens: computeEstimatedLeafInputTokens(
          subtreeTokens,
          node.eligibleSubtreeChunks,
          node.hasUnknownSubtreeTokens,
          maxLeafInputTokens,
        ),
        sourceNode: node.raw,
        childUnits: [],
      };
    }

    // 3. Recursive drill-down into children (depth 2, 3, 4+ as needed) + sibling micro-leaf merging.
    /** @type {Array<{ type: 'unit'; unit: Record<string, any> } | { type: 'barrier' }>} */
    const plannedChildSlots = [];
    for (const slot of node.eligibleChildrenSlots) {
      if (slot.type === 'barrier') {
        plannedChildSlots.push({ type: 'barrier' });
      } else {
        plannedChildSlots.push({
          type: 'unit',
          unit: planEligibleNode(slot.node, targetDepth + 1),
        });
      }
    }

    const mergedChildren = mergePlannedSiblingSlots(plannedChildSlots);

    // Post-merge single-child passthrough (e.g. parent had excluded child + 2 micro-leaves
    // that merged into 1 unit, and parent has < 120 direct tokens).
    if (mergedChildren.length === 1 && node.directTokens < SINGLE_CHILD_DIRECT_TOKEN_THRESHOLD) {
      const lifted = mergedChildren[0];
      shiftUnitDepth(lifted, -1);
      return applyPassthroughPromotion(node, lifted);
    }

    const pageBounds = mergeOneBasedPageBounds([node, ...mergedChildren]);
    const directBudget = node.directTokens > 0 ? Math.min(2000, node.directTokens) : 0;
    return {
      unitId: node.nodeId,
      primaryNodeId: node.nodeId,
      includedNodeIds: [node.nodeId],
      absorbedNodeIds: [],
      passthroughFromNodeIds: [],
      absorbedTitles: [],
      inputKind: 'synthesis',
      readMode: 'children_synthesis',
      depth: targetDepth,
      ordinal: node.ordinal,
      title: node.title,
      role: node.role,
      contentKind: node.contentKind,
      sectionPath: node.sectionPath,
      ...pageBounds,
      chunkCount: node.eligibleSubtreeChunks,
      tokenEstimate: subtreeTokens,
      directTokens: node.directTokens,
      directChunkCount: node.directChunkCount,
      hasDirectText: node.directTokens > 0 || node.directChunkCount > 0,
      hasUnknownTokens: node.hasUnknownSubtreeTokens,
      estimatedInputTokens: Math.min(
        maxLeafInputTokens,
        mergedChildren.length * ESTIMATED_CHILD_SUMMARY_INPUT_TOKENS + directBudget,
      ),
      sourceNode: node.raw,
      childUnits: mergedChildren,
    };
  }

  const topLevelUnits = eligibleRoots.map((root) => planEligibleNode(root, 1));

  // ---- Step F: Flatten units, wire parent/child maps, and compute unitFingerprints ----
  /** @type {Array<Record<string, any>>} */
  const units = [];
  /** @type {Map<string, Record<string, any>>} */
  const byId = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const childrenByParent = new Map();

  /**
   * Post-order finalize unit metadata and fingerprints.
   * @param {Record<string, any>} unit
   * @param {string | null} parentUnitId
   * @returns {Record<string, any>}
   */
  function finalizeUnit(unit, parentUnitId) {
    const rawChildren = Array.isArray(unit.childUnits) ? unit.childUnits : [];
    const finalizedChildren = rawChildren
      .map((child) => finalizeUnit(child, unit.unitId))
      .sort((a, b) => {
        if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
        if (a.depth !== b.depth) return a.depth - b.depth;
        return a.unitId.localeCompare(b.unitId);
      });

    const childUnitIds = finalizedChildren.map((c) => c.unitId);
    const childUnitFingerprints = finalizedChildren.map((c) => c.unitFingerprint);

    let unitFingerprint;
    if (unit.readMode === 'children_synthesis') {
      unitFingerprint = sha256Hex({
        plannerVersion: OVERVIEW_PLANNER_VERSION,
        docType,
        sourceSignature,
        structureFingerprint,
        inputKind: 'synthesis',
        primaryNodeId: unit.primaryNodeId,
        readMode: unit.readMode,
        includedNodeIds: unit.includedNodeIds,
        hasDirectText: Boolean(unit.hasDirectText),
        directChunkCount: Number(unit.directChunkCount) || 0,
        childUnitFingerprints,
        excludedRoles: sortedExcludedRoles,
      });
    } else {
      // Omit `granularity` so an unchanged leaf unit (including pure 1-node passthrough)
      // reuses its cached summary seamlessly across granularity switches (D18), while
      // including `docType` so switching paper <-> textbook regenerates with new prompts.
      const canonicalInputKind =
        unit.inputKind === 'passthrough' && unit.includedNodeIds.length === 1
          ? 'leaf'
          : unit.inputKind;
      const digest = sha256Hex({
        plannerVersion: OVERVIEW_PLANNER_VERSION,
        docType,
        sourceSignature,
        structureFingerprint,
        inputKind: canonicalInputKind,
        primaryNodeId: unit.primaryNodeId,
        readMode: unit.readMode,
        includedNodeIds: unit.includedNodeIds,
        excludedRoles: sortedExcludedRoles,
      });
      unitFingerprint = canonicalInputKind === 'merged' ? `merged:${digest}` : digest;
    }

    const src = unit.sourceNode && typeof unit.sourceNode === 'object' ? unit.sourceNode : {};
    const finalized = {
      unitId: unit.unitId,
      nodeId: unit.primaryNodeId,
      primaryNodeId: unit.primaryNodeId,
      parentUnitId,
      childUnitIds,
      includedNodeIds: unit.includedNodeIds,
      absorbedNodeIds: unit.absorbedNodeIds,
      passthroughFromNodeIds: unit.passthroughFromNodeIds,
      absorbedTitles: unit.absorbedTitles,
      inputKind: unit.inputKind,
      readMode: unit.readMode,
      depth: unit.depth,
      ordinal: unit.ordinal,
      title: unit.title,
      role: unit.role,
      subRole: classifySectionSubRole(
        {
          title: unit.title,
          sectionPath: unit.sectionPath,
          role: unit.role,
          pageStart: unit.pageStartIndex ?? (unit.pageStart != null ? unit.pageStart - 1 : null),
          tokenEstimate: unit.tokenEstimate,
        },
        {
          firstBodyPage,
          pageCount: effectivePageCount > 0 ? effectivePageCount : null,
        },
      ),
      contentKind: unit.contentKind,
      sectionPath: unit.sectionPath,
      pageStart: unit.pageStart,
      pageEnd: unit.pageEnd,
      pageNumber: unit.pageNumber,
      pageStartIndex: unit.pageStartIndex,
      pageEndIndex: unit.pageEndIndex,
      pageRange: unit.pageRange,
      chunkCount: unit.chunkCount,
      tokenEstimate: unit.tokenEstimate,
      directTokens: Number(unit.directTokens) || 0,
      directChunkCount: Number(unit.directChunkCount) || 0,
      hasDirectText: Boolean(unit.hasDirectText),
      estimatedInputTokens: unit.estimatedInputTokens,
      unitFingerprint,
      // Pass through persisted summary metadata from primary source node for reuse checks.
      summaryStatus: cleanString(src.summaryStatus),
      summaryText: cleanString(src.summaryText),
      summaryPreview: cleanString(src.summaryPreview),
      summaryModelKey: cleanString(src.summaryModelKey),
      summaryInputFingerprint: cleanString(src.summaryInputFingerprint),
    };

    units.push(finalized);
    byId.set(finalized.unitId, finalized);
    if (finalizedChildren.length > 0) {
      childrenByParent.set(finalized.unitId, finalizedChildren);
    }

    return finalized;
  }

  const finalizedTopLevelUnits = topLevelUnits
    .map((root) => finalizeUnit(root, null))
    .sort((a, b) => {
      if (a.ordinal !== b.ordinal) return a.ordinal - b.ordinal;
      if (a.depth !== b.depth) return a.depth - b.depth;
      return a.unitId.localeCompare(b.unitId);
    });

  units.sort((left, right) => {
    if (left.ordinal !== right.ordinal) return left.ordinal - right.ordinal;
    if (left.depth !== right.depth) return left.depth - right.depth;
    return left.unitId.localeCompare(right.unitId);
  });

  /** @type {Array<Record<string, any>>} */
  const leaves = [];
  /** @type {Array<Record<string, any>>} */
  const parents = [];
  for (const unit of units) {
    const children = childrenByParent.get(unit.unitId);
    if (!children || children.length === 0) {
      leaves.push(unit);
    } else {
      parents.push(unit);
    }
  }

  // ---- Step G: Anti-Front-Matter 4-Slot Partitioning & Token/Page-Weighted Group-and-Reduce (P0-2 / D23) ----
  /** @type {Array<Record<string, any>>} */
  const excludedNarrativeUnits = [];
  /** @type {Array<Record<string, any>>} */
  const prefaceUnits = [];
  /** @type {Array<Record<string, any>>} */
  const bodyCandidateUnits = [];

  for (const chapter of finalizedTopLevelUnits) {
    if (
      chapter.role === 'references'
      || chapter.role === 'index'
      || DOC_OVERVIEW_EXCLUDED_SUBROLES.has(chapter.subRole)
    ) {
      excludedNarrativeUnits.push(chapter);
    } else if (chapter.subRole === 'preface_abstract') {
      prefaceUnits.push(chapter);
    } else {
      bodyCandidateUnits.push(chapter);
    }
  }

  // Fallback for tiny edge-case documents containing only preface or non-body top-level chapters.
  const narrativeBodyUnits = bodyCandidateUnits.length > 0
    ? bodyCandidateUnits
    : (prefaceUnits.length > 0 ? prefaceUnits : finalizedTopLevelUnits);

  const excludedNarrativeSummaryParts = [];
  if (excludedNarrativeUnits.length > 0) {
    /** @type {Record<string, number>} */
    const subRoleCounts = {};
    for (const u of excludedNarrativeUnits) {
      const key = u.role === 'references' || u.role === 'index' ? u.role : (u.subRole || 'front_matter');
      subRoleCounts[key] = (subRoleCounts[key] || 0) + 1;
    }
    const breakdown = Object.entries(subRoleCounts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([kind, count]) => `${kind}:${count}`)
      .join(', ');
    excludedNarrativeSummaryParts.push(`excluded non-narrative sections (${excludedNarrativeUnits.length}: ${breakdown})`);
  }
  if (excludedNoiseNodeCount > 0) {
    excludedNarrativeSummaryParts.push(`excluded references/index nodes (${excludedNoiseNodeCount})`);
  }
  const structureInventory = [
    `Body chapters: ${narrativeBodyUnits.length}`,
    prefaceUnits.length > 0 ? `Preface/Abstract anchors: ${prefaceUnits.length}` : '',
    effectivePageCount > 0 ? `Pages: ${effectivePageCount}` : '',
    ...excludedNarrativeSummaryParts,
  ].filter(Boolean).join(' | ');

  /** @param {Record<string, any>} unit */
  const computeNarrativeWeight = (unit) => {
    const pageSpan = (unit.pageStart != null && unit.pageEnd != null)
      ? Math.max(1, unit.pageEnd - unit.pageStart + 1)
      : 1;
    const tokWeight = Number(unit.tokenEstimate) || 0;
    const chunkWeight = (Number(unit.chunkCount) || 0) * FALLBACK_TOKENS_PER_CHUNK;
    return Math.max(1, tokWeight || chunkWeight || pageSpan * 400);
  };

  /** @type {Array<Record<string, any>>} */
  const documentGroupUnits = [];

  if (narrativeBodyUnits.length > 2) {
    const groupTargetBudget = Math.floor(maxDocumentOverviewInputTokens * 0.6);
    const maxItemsPerGroup = Math.max(
      2,
      Math.floor(groupTargetBudget / ESTIMATED_CHAPTER_CARD_DOC_TOKENS),
    );

    /**
     * @type {Array<{
     *   id: string;
     *   title: string;
     *   chapterUnitIds: string[];
     *   pageStart: number | null;
     *   pageEnd: number | null;
     *   weight: number;
     *   fingerprint: string;
     * }>}
     */
    let currentLayer = narrativeBodyUnits.map((chapter) => ({
      id: chapter.unitId,
      title: chapter.title || chapter.unitId,
      chapterUnitIds: [chapter.unitId],
      pageStart: chapter.pageStart,
      pageEnd: chapter.pageEnd,
      weight: computeNarrativeWeight(chapter),
      fingerprint: chapter.unitFingerprint,
    }));

    let level = 1;
    let groupOrdinal = 0;

    while (
      currentLayer.length > 2
      && currentLayer.length * ESTIMATED_CHAPTER_CARD_DOC_TOKENS > maxDocumentOverviewInputTokens
    ) {
      const groupCount = Math.ceil(currentLayer.length / maxItemsPerGroup);
      if (groupCount >= currentLayer.length) break;

      const totalWeight = currentLayer.reduce((sum, item) => sum + item.weight, 0);
      const targetGroupWeight = totalWeight / groupCount;

      const nextLayer = [];
      let cursor = 0;

      for (let idx = 0; idx < groupCount; idx += 1) {
        const remainingGroups = groupCount - idx;
        /** @type {typeof currentLayer} */
        const slice = [];
        let sliceWeight = 0;

        if (remainingGroups === 1) {
          while (cursor < currentLayer.length) {
            const nextItem = currentLayer[cursor];
            slice.push(nextItem);
            sliceWeight += nextItem.weight;
            cursor += 1;
          }
        } else {
          const minNeededForRest = remainingGroups - 1;
          const remainingItemsAtStart = currentLayer.length - cursor;
          const maxForThisGroup = Math.min(
            maxItemsPerGroup,
            remainingItemsAtStart - minNeededForRest,
          );
          const minForThisGroup = Math.max(
            1,
            remainingItemsAtStart - minNeededForRest * maxItemsPerGroup,
          );

          while (cursor < currentLayer.length && slice.length < maxForThisGroup) {
            const nextItem = currentLayer[cursor];
            if (slice.length >= minForThisGroup && sliceWeight > 0) {
              const distBefore = Math.abs(targetGroupWeight - sliceWeight);
              const distAfter = Math.abs(targetGroupWeight - (sliceWeight + nextItem.weight));
              if (sliceWeight >= targetGroupWeight || distAfter > distBefore) {
                break;
              }
            }
            slice.push(nextItem);
            sliceWeight += nextItem.weight;
            cursor += 1;
          }
        }

        groupOrdinal += 1;
        const groupId = level === 1
          ? `doc-group-${idx + 1}`
          : `doc-group-l${level}-${idx + 1}`;
        const firstTitle = slice[0]?.title || groupId;
        const lastTitle = slice[slice.length - 1]?.title || firstTitle;
        const title = slice.length > 1 && lastTitle !== firstTitle
          ? `${firstTitle} — ${lastTitle}`
          : firstTitle;
        const chapterUnitIds = dedupeIds(slice.flatMap((entry) => entry.chapterUnitIds));
        const inputUnitIds = slice.map((entry) => entry.id);
        const inputFingerprints = slice.map((entry) => entry.fingerprint);
        const pageBounds = mergeOneBasedPageBounds(slice);
        const estimatedInputTokens = slice.length * ESTIMATED_CHAPTER_CARD_DOC_TOKENS;
        const unitFingerprint = sha256Hex({
          plannerVersion: OVERVIEW_PLANNER_VERSION,
          docType,
          sourceSignature,
          structureFingerprint,
          inputKind: 'doc_group',
          level,
          inputUnitIds,
          inputFingerprints,
          excludedRoles: sortedExcludedRoles,
        });

        const groupUnit = {
          groupId,
          level,
          ordinal: groupOrdinal,
          title,
          chapterUnitIds,
          inputUnitIds,
          pageStart: pageBounds.pageStart,
          pageEnd: pageBounds.pageEnd,
          pageRange: pageBounds.pageRange,
          weight: sliceWeight,
          estimatedInputTokens,
          unitFingerprint,
        };

        documentGroupUnits.push(groupUnit);
        nextLayer.push({
          id: groupId,
          title,
          chapterUnitIds,
          pageStart: pageBounds.pageStart,
          pageEnd: pageBounds.pageEnd,
          weight: sliceWeight,
          fingerprint: unitFingerprint,
        });
      }

      currentLayer = nextLayer;
      level += 1;
    }
  }

  const estimatedDocumentSynthesisCalls = units.length > 0
    ? 1 + documentGroupUnits.length
    : 0;

  // ---- Build lightweight `plannedChapters` for UI preview & persistence ----
  /**
   * Count total absorbed nodes across a chapter's planned subtree.
   * @param {Record<string, any>} unit
   * @returns {number}
   */
  function countAbsorbedInSubtree(unit) {
    let total = unit.absorbedNodeIds.length;
    const children = childrenByParent.get(unit.unitId) ?? [];
    for (const child of children) {
      total += countAbsorbedInSubtree(child);
    }
    return total;
  }

  const plannedChapters = finalizedTopLevelUnits.map((chapter) => {
    const childUnits = childrenByParent.get(chapter.unitId) ?? [];
    return {
      nodeId: chapter.primaryNodeId,
      unitId: chapter.unitId,
      title: chapter.title,
      pageRange: chapter.pageRange,
      pageStart: chapter.pageStart,
      pageEnd: chapter.pageEnd,
      tokenEstimate: chapter.tokenEstimate,
      subSectionCount: childUnits.length,
      absorbedCount: countAbsorbedInSubtree(chapter),
      inputKind: chapter.inputKind,
      readMode: chapter.readMode,
      role: chapter.role,
      subRole: chapter.subRole,
      contentKind: chapter.contentKind,
      unitFingerprint: chapter.unitFingerprint,
      includedNodeIds: chapter.includedNodeIds,
      absorbedNodeIds: chapter.absorbedNodeIds,
    };
  });

  // ---- Plan-level deterministic fingerprint (includes granularity & docType) ----
  const planFingerprint = sha256Hex({
    plannerVersion: OVERVIEW_PLANNER_VERSION,
    granularity,
    docType,
    sourceSignature,
    structureFingerprint,
    excludedRoles: sortedExcludedRoles,
    unitFingerprints: units.map((u) => [u.unitId, u.unitFingerprint]),
    documentGroupFingerprints: documentGroupUnits.map((g) => [g.groupId, g.unitFingerprint]),
  });

  return {
    plannerVersion: OVERVIEW_PLANNER_VERSION,
    granularity,
    docType,
    planFingerprint,
    units,
    byId,
    childrenByParent,
    leaves,
    parents,
    topLevelUnits: finalizedTopLevelUnits,
    narrativeBodyUnits,
    prefaceUnits,
    excludedNarrativeUnits,
    structureInventory,
    documentGroupUnits,
    plannedChapters,
    estimatedDocumentSynthesisCalls,
    excludedNoiseNodeCount,
    filteredContentCount,
    filteredNodeIds,
    emptySkippedNodeCount,
    rawNodeCount,
  };
}

/**
 * Determine whether a non-exact-hit coarser unit (e.g. `compact` merged unit) has 100% of its
 * substantive `includedNodeIds` covered by cached finer-grained summaries in `rag_node_summary_cache`.
 *
 * Returns:
 * - `{ reuseKind: 'rollup_from_cached', zeroLlmProjection: true, sourceCacheEntries: [entry] }`
 *   when a single cached finer-grained summary covers the entire unit (0-LLM direct projection)
 * - `{ reuseKind: 'rollup_from_cached', zeroLlmProjection: false, sourceCacheEntries: entries }`
 *   when 2+ cached finer-grained summaries cover 100% of the unit (~300-500 tok lightweight compression)
 * - `{ reuseKind: 'none', zeroLlmProjection: false, sourceCacheEntries: [] }` otherwise.
 *
 * @param {Record<string, any>} unit
 * @param {Array<Record<string, any>>} healthyCacheEntries
 * @param {Map<string, Record<string, any>>} rawNodeById
 */
function resolveCrossGranularityRollup(unit, healthyCacheEntries, rawNodeById) {
  const none = { reuseKind: 'none', zeroLlmProjection: false, sourceCacheEntries: [] };
  if (!unit || unit.readMode === 'children_synthesis') return none;
  const included = Array.isArray(unit.includedNodeIds) ? unit.includedNodeIds : [];
  if (included.length === 0 || !Array.isArray(healthyCacheEntries) || healthyCacheEntries.length === 0) {
    return none;
  }

  // Determine target nodeIds that actually hold content within this unit.
  // When a parent container has absorbed children (subtree collapse) and zero direct chunks/tokens,
  // covering all absorbed children covers 100% of the unit's content.
  const absorbed = Array.isArray(unit.absorbedNodeIds) ? unit.absorbedNodeIds : [];
  const primaryNode = rawNodeById?.get(unit.primaryNodeId);
  const childSumChunks = absorbed.reduce(
    (sum, id) => sum + (Number(rawNodeById?.get(id)?.chunkCount) || 0),
    0,
  );
  const primaryDirectChunks = primaryNode && absorbed.length > 0
    ? Math.max(0, (Number(primaryNode.chunkCount) || 0) - childSumChunks)
    : (Number(primaryNode?.chunkCount) || 0);
  const targetIds = absorbed.length > 0 && primaryDirectChunks === 0
    ? absorbed.filter((id) => {
        const n = rawNodeById?.get(id);
        return !n || (Number(n.chunkCount) || 0) > 0 || (Number(n.tokenEstimate) || 0) > 0;
      })
    : included;

  if (targetIds.length === 0) return none;
  const targetSet = new Set(targetIds);
  const includedSet = new Set(included);

  // Collect candidate cache entries that strictly belong to this unit's included nodes
  // (exclude entries with broader coverage outside this unit or identical primary-only synthesis
  // so multi-child collapsed units roll up from their finer-grained children).
  /** @type {Array<{ entry: Record<string, any>; covers: string[] }>} */
  const candidates = [];
  for (const entry of healthyCacheEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const parsed = entry.parsedSummary && typeof entry.parsedSummary === 'object'
      ? entry.parsedSummary
      : null;
    const entryIncluded = Array.isArray(parsed?.includedNodeIds) && parsed.includedNodeIds.length > 0
      ? parsed.includedNodeIds.map(cleanString).filter(Boolean)
      : (cleanString(entry.nodeId) ? [cleanString(entry.nodeId)] : []);
    if (entryIncluded.length === 0) continue;
    // Skip any cache entry that includes nodes outside this unit
    if (!entryIncluded.every((id) => includedSet.has(id))) continue;
    // For a multi-child collapsed unit, skip a stale parent-synthesis entry for primaryNodeId alone
    // when absorbed children exist, so finer-grained child entries are used.
    if (absorbed.length > 0 && entryIncluded.length === 1 && entryIncluded[0] === unit.primaryNodeId && !targetSet.has(unit.primaryNodeId)) {
      continue;
    }
    const covers = entryIncluded.filter((id) => targetSet.has(id));
    if (covers.length > 0) {
      candidates.push({ entry, covers });
    }
  }

  if (candidates.length === 0) return none;

  // Greedy exact-cover selection preferring entries that cover the most uncovered targets without overlap.
  /** @type {Set<string>} */
  const covered = new Set();
  /** @type {Array<Record<string, any>>} */
  const selected = [];
  candidates.sort((a, b) => b.covers.length - a.covers.length || (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0));

  for (const cand of candidates) {
    if (cand.covers.some((id) => covered.has(id))) continue;
    selected.push(cand.entry);
    for (const id of cand.covers) covered.add(id);
    if (covered.size === targetSet.size) break;
  }

  if (covered.size !== targetSet.size || selected.length === 0) {
    return none;
  }

  // Order selected summaries by their first covered node's position in `included`.
  const posById = new Map(included.map((id, idx) => [id, idx]));
  selected.sort((a, b) => {
    const aPos = posById.get(cleanString(a.nodeId)) ?? 999999;
    const bPos = posById.get(cleanString(b.nodeId)) ?? 999999;
    return aPos - bPos;
  });

  return {
    reuseKind: 'rollup_from_cached',
    zeroLlmProjection: selected.length === 1,
    sourceCacheEntries: selected,
  };
}

module.exports = {
  OVERVIEW_PLANNER_VERSION,
  OVERVIEW_GRANULARITIES,
  DEFAULT_OVERVIEW_GRANULARITY,
  DOC_OVERVIEW_EXCLUDED_SUBROLES,
  SUBTREE_COLLAPSE_TOKEN_BUDGET,
  MICRO_LEAF_TOKEN_THRESHOLD,
  SINGLE_CHILD_DIRECT_TOKEN_THRESHOLD,
  DEFAULT_DOC_OVERVIEW_INPUT_TOKEN_BUDGET,
  normalizeOverviewGranularity,
  classifyOverviewContentKind,
  buildOverviewSynthesisPlan,
  resolveCrossGranularityRollup,
};
