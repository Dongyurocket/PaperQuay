const CITATION_KEY_PATTERN = /^[A-Za-z0-9_:\-.]+$/;
const ORCID_PATTERN = /^\d{4}-\d{4}-\d{4}-[\dX]{4}$/i;
const CJK_CHAR_PATTERN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const JAPANESE_KANA_PATTERN = /[\u3040-\u30ff]/;
const MIN_PAPER_YEAR = 1000;
const MAX_PAPER_YEAR = 2199;
const PAPER_TIERS = Object.freeze(['T1', 'T2', 'T3', 'ref', 'archive']);
const PAPER_TIER_BY_LOWER = new Map(PAPER_TIERS.map((tier) => [tier.toLowerCase(), tier]));

/**
 * Validate and canonicalize `papers.tier` ('T1' | 'T2' | 'T3' | 'ref' | 'archive' | null).
 * Empty string or null clears the value to null.
 * @param {unknown} value
 * @returns {'T1' | 'T2' | 'T3' | 'ref' | 'archive' | null}
 */
function normalizePaperTier(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new Error(`Invalid paper tier: ${value}. Allowed: ${PAPER_TIERS.join(', ')}`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  const canonical = PAPER_TIER_BY_LOWER.get(trimmed.toLowerCase());
  if (!canonical) {
    throw new Error(`Invalid paper tier: ${value}. Allowed: ${PAPER_TIERS.join(', ')}`);
  }
  return /** @type {'T1' | 'T2' | 'T3' | 'ref' | 'archive'} */ (canonical);
}

function validPaperYear(yearNumber) {
  return Number.isInteger(yearNumber) && yearNumber >= MIN_PAPER_YEAR && yearNumber <= MAX_PAPER_YEAR
    ? String(yearNumber)
    : null;
}

/**
 * Normalize numeric/float/date/Chinese year values into a 4-digit year string (1000-2199).
 * Examples: 2024 / 2024.0 / "2024.0" / "2024-05-01" / "2024年" -> "2024"; invalid/empty -> null.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizePaperYear(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return validPaperYear(value);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  const exactOrFloat = /^(\d{4})(?:\.0+)?$/.exec(trimmed);
  if (exactOrFloat) return validPaperYear(Number(exactOrFloat[1]));

  const dateOrLocalized = /^(\d{4})(?:[-/年](?:\d{1,2}(?:[-/月]\d{1,2}日?)?|.*)|年)$/.exec(trimmed);
  if (dateOrLocalized) return validPaperYear(Number(dateOrLocalized[1]));

  return null;
}

/**
 * Chinese title check matching src/utils/languageDetect.ts#isChineseText:
 * contains CJK ideographs and excludes Japanese kana.
 * @param {unknown} value
 * @returns {boolean}
 */
function isChineseTitleText(value) {
  return typeof value === 'string' && CJK_CHAR_PATTERN.test(value) && !JAPANESE_KANA_PATTERN.test(value);
}

function canonicalizeBcp47Language(value) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized) return null;

  try {
    return Intl.getCanonicalLocales(normalized)[0] || null;
  } catch {
    return null;
  }
}

function normalizeCitationKey(value) {
  if (value !== null && value !== undefined && typeof value !== 'string') {
    throw new Error(`Invalid citation key: ${value}`);
  }
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized) return null;
  if (!CITATION_KEY_PATTERN.test(normalized)) throw new Error(`Invalid citation key: ${value}`);
  return normalized;
}

function normalizeOrcid(value) {
  const normalized = (typeof value === 'string' ? value.trim() : '')
    .replace(/^https?:\/\/(?:www\.)?orcid\.org\//i, '')
    .replace(/^orcid:/i, '')
    .trim();
  if (!normalized) return null;
  if (!ORCID_PATTERN.test(normalized)) throw new Error(`Invalid ORCID: ${value}`);

  const compact = normalized.replace(/-/g, '');
  let total = 0;
  for (const digit of compact.slice(0, -1)) {
    total = (total + Number(digit)) * 2;
  }
  const remainder = total % 11;
  const checkValue = (12 - remainder) % 11;
  const expected = checkValue === 10 ? 'X' : String(checkValue);
  if (normalized.slice(-1).toUpperCase() !== expected) throw new Error(`Invalid ORCID checksum: ${value}`);
  return normalized.slice(0, -1) + expected;
}

module.exports = {
  CITATION_KEY_PATTERN,
  ORCID_PATTERN,
  PAPER_TIERS,
  canonicalizeBcp47Language,
  isChineseTitleText,
  normalizeCitationKey,
  normalizeOrcid,
  normalizePaperTier,
  normalizePaperYear,
};
