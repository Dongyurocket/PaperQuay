import type {
  RagDocumentOverviewPayloadV2,
  RagOutlineSectionSubRole,
  RagOverviewChapterCardV2,
} from '../../../services/desktop';
import type {
  QaModelPreset,
  RagLongDocType,
  RagOverviewGranularity,
} from '../../../types/reader';

export type SummaryCorruptionReason =
  | 'backend_flagged'
  | 'truncated_json'
  | 'raw_json_array'
  | 'raw_json_object'
  | 'math_bracket_fragment';

export interface SanitizedSummaryResult {
  /** Clean readable text when extractable; empty string when only broken JSON/garbage exists. */
  text: string;
  corrupted: boolean;
  extractedFromJson: boolean;
  reason?: SummaryCorruptionReason;
}

export interface OverviewCorruptionReport {
  corruptedCount: number;
  corruptedNodeIds: string[];
  executiveSummaryCorrupted: boolean;
}

const FRONT_BACK_SUBROLES = new Set<string>([
  'cover_copyright',
  'marketing_front',
  'formula_sheet',
  'preface_abstract',
  'toc_echo',
  'exercises',
]);

const FRONT_BACK_ROLES = new Set<string>(['front_matter', 'references', 'index']);

const BARE_MATH_INTERVAL_RE = /^\[\s*[-+]?\d+(?:\.\d+)?(?:\s*[,;]\s*[-+]?\d+(?:\.\d+)?)*\s*\]$/;
const JSON_KEY_SIGNAL_RE = /"(?:executiveSummary|summary|coreThemes|keyPoints|readingGuide|keyTakeaways|keyEquationsOrTables|chapters)"\s*:/;
const JSON_STRING_FIELD_RE = /"(?:executiveSummary|summary)"\s*:\s*"((?:\\.|[^"\\])*)/;

function unescapeJsonFragment(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '')
    .replace(/\\t/g, '  ')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

function tryExtractProseFromJsonArray(trimmed: string): { prose: string; isMathOnly: boolean } {
  if (BARE_MATH_INTERVAL_RE.test(trimmed)) {
    return { prose: '', isMathOnly: true };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const strings = parsed
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length >= 6 && !BARE_MATH_INTERVAL_RE.test(item));
      if (strings.length > 0) {
        return { prose: strings.join('；'), isMathOnly: false };
      }
      return { prose: '', isMathOnly: parsed.every((item) => typeof item === 'number') };
    }
  } catch {
    // Truncated JSON array: extract readable double-quoted strings if present.
    const matches: string[] = [];
    const stringRe = /"((?:\\.|[^"\\]){6,})"/g;
    let m: RegExpExecArray | null;
    while ((m = stringRe.exec(trimmed)) !== null) {
      const value = unescapeJsonFragment(m[1]);
      if (value && !JSON_KEY_SIGNAL_RE.test(`"${value}":`)) {
        matches.push(value);
      }
    }
    if (matches.length > 0) {
      return { prose: matches.join('；'), isMathOnly: false };
    }
  }
  return { prose: '', isMathOnly: false };
}

function tryExtractProseFromJsonObject(trimmed: string): string {
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ['executiveSummary', 'summary']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim().length > 0) {
          return value.trim();
        }
      }
      for (const key of ['coreThemes', 'keyPoints', 'keyTakeaways']) {
        const value = record[key];
        if (Array.isArray(value)) {
          const items = value
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .map((item) => item.trim());
          if (items.length > 0) {
            return items.join('；');
          }
        }
      }
    }
  } catch {
    // Truncated JSON object: extract partial "summary" or "executiveSummary" string.
    const fieldMatch = trimmed.match(JSON_STRING_FIELD_RE);
    if (fieldMatch && fieldMatch[1]) {
      const extracted = unescapeJsonFragment(fieldMatch[1]);
      if (extracted.length >= 6) {
        return extracted;
      }
    }
  }
  return '';
}

/**
 * Detect whether a persisted summary string looks like truncated/raw JSON or bare array artifacts.
 */
export function isCorruptedSummaryText(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  if (BARE_MATH_INTERVAL_RE.test(trimmed)) return true;

  const strippedFence = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (strippedFence.startsWith('{')) {
    return true;
  }
  if (strippedFence.startsWith('[')) {
    // Distinguish bare JSON arrays like `["..."]` or `[0, 2]` or truncated `["...` from ordinary markdown links `[title](url)`
    if (/^\[[^\]]+\]\([^)]+\)/.test(strippedFence)) {
      return false;
    }
    if (
      BARE_MATH_INTERVAL_RE.test(strippedFence) ||
      /^\[\s*"/.test(strippedFence) ||
      /^\[\s*\{/.test(strippedFence) ||
      /^\[\s*\]$/.test(strippedFence) ||
      /^\[\s*-?\d+(?:\.\d+)?(?:\s*,\s*-?\d+(?:\.\d+)?)*\s*(?:\]|$)/.test(strippedFence)
    ) {
      return true;
    }
  }
  if (JSON_KEY_SIGNAL_RE.test(strippedFence)) {
    return true;
  }
  return false;
}

/**
 * Defensive client-side sanitizer for overview/chapter/subsection summary prose.
 * Never returns raw broken JSON `[...]` or `{...` verbatim as clean prose; extracts
 * readable fallback text when possible while preserving `corrupted: true`.
 */
export function sanitizeOverviewSummaryText(
  raw: string | null | undefined,
  backendCorrupted = false,
): SanitizedSummaryResult {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) {
    return {
      text: '',
      corrupted: Boolean(backendCorrupted),
      extractedFromJson: false,
      ...(backendCorrupted ? { reason: 'backend_flagged' as const } : {}),
    };
  }

  const strippedFence = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (BARE_MATH_INTERVAL_RE.test(strippedFence)) {
    return {
      text: '',
      corrupted: true,
      extractedFromJson: false,
      reason: 'math_bracket_fragment',
    };
  }

  if (strippedFence.startsWith('{')) {
    const extracted = tryExtractProseFromJsonObject(strippedFence);
    let isCompleteJson = false;
    try {
      JSON.parse(strippedFence);
      isCompleteJson = true;
    } catch {
      isCompleteJson = false;
    }
    return {
      text: extracted,
      corrupted: true,
      extractedFromJson: extracted.length > 0,
      reason: isCompleteJson ? 'raw_json_object' : 'truncated_json',
    };
  }

  if (strippedFence.startsWith('[') && isCorruptedSummaryText(strippedFence)) {
    const { prose, isMathOnly } = tryExtractProseFromJsonArray(strippedFence);
    return {
      text: prose,
      corrupted: true,
      extractedFromJson: prose.length > 0,
      reason: isMathOnly ? 'math_bracket_fragment' : 'raw_json_array',
    };
  }

  if (JSON_KEY_SIGNAL_RE.test(strippedFence)) {
    const extracted = tryExtractProseFromJsonObject(strippedFence);
    return {
      text: extracted,
      corrupted: true,
      extractedFromJson: extracted.length > 0,
      reason: 'truncated_json',
    };
  }

  return {
    text: trimmed,
    corrupted: Boolean(backendCorrupted),
    extractedFromJson: false,
    ...(backendCorrupted ? { reason: 'backend_flagged' as const } : {}),
  };
}

/**
 * Inspect an overview payload (combining backend corruption metadata with client-side defensive scanning).
 */
export function inspectOverviewCorruption(
  payload: RagDocumentOverviewPayloadV2 | null | undefined,
): OverviewCorruptionReport {
  if (!payload) {
    return { corruptedCount: 0, corruptedNodeIds: [], executiveSummaryCorrupted: false };
  }

  const corruptedIds = new Set<string>();
  if (Array.isArray(payload.corruptedNodeIds)) {
    for (const id of payload.corruptedNodeIds) {
      if (typeof id === 'string' && id.trim()) {
        corruptedIds.add(id.trim());
      }
    }
  }

  const execSanitized = sanitizeOverviewSummaryText(
    payload.overview?.executiveSummary,
    payload.executiveSummaryCorrupted === true,
  );
  const executiveSummaryCorrupted =
    payload.executiveSummaryCorrupted === true || execSanitized.corrupted;

  const chapters: RagOverviewChapterCardV2[] =
    Array.isArray(payload.chapters) && payload.chapters.length > 0
      ? payload.chapters
      : Array.isArray(payload.overview?.chapters)
        ? (payload.overview.chapters as RagOverviewChapterCardV2[])
        : [];

  for (const chapter of chapters) {
    const chFlagged =
      chapter.corrupted === true ||
      chapter.summaryStatus === 'error' ||
      corruptedIds.has(chapter.nodeId);
    const chSanitized = sanitizeOverviewSummaryText(chapter.summary, chFlagged);
    if (chSanitized.corrupted && chapter.nodeId) {
      corruptedIds.add(chapter.nodeId);
    }
    if (Array.isArray(chapter.subSections)) {
      for (const sub of chapter.subSections) {
        const subFlagged =
          sub.corrupted === true ||
          sub.summaryStatus === 'error' ||
          corruptedIds.has(sub.nodeId);
        const subSanitized = sanitizeOverviewSummaryText(sub.summary, subFlagged);
        if (subSanitized.corrupted && sub.nodeId) {
          corruptedIds.add(sub.nodeId);
        }
      }
    }
  }

  const backendCount = Math.max(0, Math.round(Number(payload.corruptedSummaryCount) || 0));
  const detectedNodeCount = corruptedIds.size;
  const corruptedCount = Math.max(
    backendCount,
    detectedNodeCount + (executiveSummaryCorrupted && detectedNodeCount === 0 ? 1 : 0),
  );

  return {
    corruptedCount,
    corruptedNodeIds: Array.from(corruptedIds),
    executiveSummaryCorrupted,
  };
}

/**
 * Derive a display default docType from library `paper.itemType` without forcing backend overwrite.
 */
export function mapItemTypeToDefaultDocType(itemType?: string | null): RagLongDocType {
  const normalized = String(itemType ?? '').trim().toLowerCase();
  if (!normalized) return 'paper';
  if (
    normalized === 'thesis' ||
    normalized === 'dissertation' ||
    normalized.includes('thesis') ||
    normalized.includes('dissertation')
  ) {
    return 'thesis';
  }
  if (
    normalized === 'book' ||
    normalized === 'booksection' ||
    normalized === 'book_section' ||
    normalized === 'textbook' ||
    normalized === 'monograph' ||
    normalized.includes('book')
  ) {
    return 'textbook';
  }
  if (
    normalized === 'report' ||
    normalized === 'technicalreport' ||
    normalized === 'technical_report' ||
    normalized.includes('report')
  ) {
    return 'report';
  }
  if (
    normalized === 'manual' ||
    normalized === 'handbook' ||
    normalized === 'standard' ||
    normalized === 'specification' ||
    normalized.includes('manual') ||
    normalized.includes('handbook')
  ) {
    return 'manual';
  }
  return 'paper';
}

/**
 * Unified desktop overview model preset resolution:
 * [summaryModelPresetId, selectedQaPresetId, qaModelPresets[0]] with graceful null fallback.
 */
export function resolveDesktopOverviewModelPreset(params: {
  summaryModelPresetId?: string | null;
  selectedQaPresetId?: string | null;
  qaModelPresets: readonly QaModelPreset[];
}): QaModelPreset | null {
  const { summaryModelPresetId, selectedQaPresetId, qaModelPresets } = params;
  if (!Array.isArray(qaModelPresets) || qaModelPresets.length === 0) {
    return null;
  }
  const summaryId = typeof summaryModelPresetId === 'string' ? summaryModelPresetId.trim() : '';
  if (summaryId) {
    const matched = qaModelPresets.find((preset) => preset.id === summaryId);
    if (matched) return matched;
  }
  const qaId = typeof selectedQaPresetId === 'string' ? selectedQaPresetId.trim() : '';
  if (qaId) {
    const matched = qaModelPresets.find((preset) => preset.id === qaId);
    if (matched) return matched;
  }
  return qaModelPresets[0] ?? null;
}

/**
 * Identify low-priority front-matter / back-matter / exercises chapters that collapse into a drawer by default.
 */
export function isFrontOrBackMatterChapter(chapter: {
  role?: string | null;
  subRole?: RagOutlineSectionSubRole | string | null;
  contentKind?: string | null;
}): boolean {
  const subRole = typeof chapter.subRole === 'string' ? chapter.subRole.trim().toLowerCase() : '';
  if (subRole && FRONT_BACK_SUBROLES.has(subRole)) {
    return true;
  }
  const role = typeof chapter.role === 'string' ? chapter.role.trim().toLowerCase() : '';
  if (role && FRONT_BACK_ROLES.has(role)) {
    return true;
  }
  return false;
}

export function formatStructureSourceLabel(
  source: string | null | undefined,
  l: (zh: string, en: string) => string,
): string {
  const normalized = String(source ?? '').trim().toLowerCase();
  switch (normalized) {
    case 'pdf_outline':
      return l('PDF 原生目录', 'PDF Outline');
    case 'printed_toc':
      return l('印刷目录', 'Printed TOC');
    case 'mineru_headings':
    case 'mineru_layout':
      return l('MinerU 排版', 'MinerU Layout');
    case 'llm_arbitrated':
    case 'ai_calibrated':
      return l('AI 校准目录', 'AI Calibrated');
    case 'synthetic':
      return l('自动切分', 'Synthetic');
    case 'none':
    case 'unavailable':
    case 'excluded':
      return l('暂无目录', 'No Outline');
    default:
      return normalized || l('未知来源', 'Unknown');
  }
}

export function formatGranularityLabel(
  granularity: RagOverviewGranularity | null | undefined,
  l: (zh: string, en: string) => string,
): string {
  if (granularity === 'compact') return l('精简', 'Compact');
  if (granularity === 'detailed') return l('详尽', 'Detailed');
  return l('标准', 'Standard');
}
